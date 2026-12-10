import { createHash, randomUUID } from "node:crypto";
import { defineAgent, llm, voice, type JobContext, type JobProcess } from "@livekit/agents";
import { resolveJobConfig } from "./config/resolveConfig.js";
import { extractJobMetadata } from "./config/metadata.js";
import { loadEnv } from "./config/env.js";
import {
  assertProviderAllowed,
  createRealtimeModel,
  getRealtimeProviderCapabilities,
} from "./providers/registry.js";
import { createInitialState, appendTurn, type InterviewState } from "./interview/interviewState.js";
import { chatRoleToTranscriptRole } from "./interview/transcriptStore.js";
import { buildSessionSeed, type RecoveryTranscriptTurn } from "./interview/reseed.js";
import { createOpeningReminder } from "./interview/openingReminder.js";
import { loadRecoverySource } from "./interview/recoverySource.js";
import {
  candidateIdentityFromParticipantId,
  followUpTimeBudget,
  interviewDeadlineMs,
  watchInterviewEnd,
  type InterviewEndReason,
} from "./interview/roomEndWatcher.js";
import { deleteRoomBestEffort } from "./interview/roomTeardown.js";
import {
  ContextManager,
  type ManagedSession,
  type SessionOutcome,
} from "./interview/contextManager.js";
import { RedisJobTracker } from "./ops/jobTracker.js";
import { getRedis } from "./state/redisClient.js";
import { RedisStore } from "./state/redisStore.js";
import { logger } from "./ops/logger.js";
import { Recorder, type RecordingResult } from "./recording/recorder.js";
import { resolveRecordingFilepath } from "./recording/recordingPlan.js";
import { LiveKitEgressGateway } from "./recording/egressGateway.js";
import { createS3Preflight } from "./recording/s3Preflight.js";
import { sendWebhook, type WebhookEvent } from "./ops/webhook.js";
import { getChildTelemetry } from "./ops/telemetry.js";
import type { JobRecord } from "./types/tracker.js";
import { buildUsageReceipt, deliverUsage } from "./ops/aiUsage.js";

// Phase 4: recording + final webhook. On top of Phase 3 (reconnect + reseed),
// the worker starts the S3 preflight and LiveKit Egress in parallel with the
// realtime session so the greeting is not blocked on egress (required-vs-degrade
// per RECORDING_REQUIRED, §16). A required recording failure still fails the
// job and closes a session that has already started. Teardown stops the egress
// and emits exactly one final-state webhook — job_completed or job_failed —
// with a bounded retry (§17). Webhook delivery never crashes teardown. The
// Phase 3 ContextManager + per-turn Redis write-through are intact.

export default defineAgent({
  prewarm: async (_proc: JobProcess) => {
    // Register before LiveKit prepares its Cloud tracer for a dispatched job.
    const env = loadEnv();
    await getChildTelemetry(env.serviceName, env.otelExporterOtlpEndpoint);
  },

  entry: async (ctx: JobContext): Promise<void> => {
    const jobStartMs = Date.now();
    const extractedMetadata = extractJobMetadata(ctx);
    const cfg = resolveJobConfig(extractedMetadata.metadata, ctx.job?.id ?? ctx.room.name);
    const env = loadEnv();
    assertProviderAllowed({ cfg, env });
    const providerCapabilities = getRealtimeProviderCapabilities({ cfg, env });

    // Per-process metrics (§20); started once per child and reused across jobs.
    const telemetry = await getChildTelemetry(env.serviceName, env.otelExporterOtlpEndpoint);
    const metrics = telemetry.metrics;
    ctx.addShutdownCallback(() => telemetry.flush());
    const jobLabels = { provider: cfg.model_provider, model: cfg.model };

    const roomName = resolveAssignedRoomName(ctx);

    const log = logger.child({
      job_id: cfg.job_id,
      interview_id: cfg.interview_id,
      provider: cfg.model_provider,
      model: cfg.model,
      room: roomName,
      metadata_source: extractedMetadata.source,
    });
    const usageDeliveries = new Set<Promise<void>>();
    if (!env.aiUsageUrl) {
      log.warn({ event: "ai_usage_not_configured" }, "AI usage reporting is not configured");
    }
    log.info(
      {
        event: "interview_instruction_resolved",
        instruction_length: cfg.system_instruction.length,
        instruction_sha256: createHash("sha256")
          .update(cfg.system_instruction, "utf8")
          .digest("hex"),
        native_recovery: providerCapabilities.nativeRecovery,
      },
      "using API-authored interview instruction",
    );

    const store = new RedisStore(getRedis());
    const tracker = new RedisJobTracker(store);
    // Job updates are read-modify-write. Recording status and session status
    // now land at the same time, so serialize them or one patch drops the other.
    let trackerWrites: Promise<void> = Promise.resolve();
    const updateJob = (patch: Partial<JobRecord>): Promise<void> => {
      const write = trackerWrites.then(() => tracker.update(cfg.job_id, patch));
      trackerWrites = write.then(
        () => undefined,
        () => undefined,
      );
      return write;
    };

    await tracker.create(cfg.job_id, {
      room: roomName,
      provider: cfg.model_provider,
      model: cfg.model,
      status: "starting",
    });
    await store.saveRecoverySnapshot(cfg.job_id, cfg.recovery_snapshot);
    await store.saveSystemInstruction(cfg.job_id, cfg.system_instruction);
    metrics.jobStarted(jobLabels);

    // Deterministic interview state shared across reconnects, write-through to
    // Redis so a reseed (or crash-and-retry) can rebuild context.
    let state: InterviewState = createInitialState({
      jobId: cfg.job_id,
      interviewId: cfg.interview_id,
      now: new Date().toISOString(),
    });
    await store.saveInterviewState(state);

    // Serialize all state writes (turns and reconnect bookkeeping) so they can't
    // interleave a read-modify-write. Failures are logged, never swallowed, and
    // must not abort the live interview.
    let writeChain: Promise<void> = Promise.resolve();
    const enqueueWrite = (fn: () => Promise<void>): void => {
      writeChain = writeChain.then(fn).catch((err: unknown) => {
        log.error({ event: "redis_write_failed", err }, "failed to persist state");
        metrics.redisWriteFailed();
      });
    };

    const persistTurn = async (role: string, text: string, at: string): Promise<void> => {
      const speaker = chatRoleToTranscriptRole(role);
      await store.appendTranscript({
        jobId: cfg.job_id,
        interviewId: cfg.interview_id,
        room: roomName,
        role: speaker,
        text,
        at,
      });
      if (speaker === "interviewer" || speaker === "candidate") {
        state = appendTurn(state, { role: speaker, text, at });
        await store.saveInterviewState(state);
        await updateJob({ turns: state.stats.turns, lastActivityAt: at });
      }
    };

    // Recording (§16). The Recorder owns the required-vs-degrade policy; the
    // S3/LiveKit I/O lives behind injected adapters. Built up front so teardown
    // (in `finally`) can stop the egress regardless of how the job ended.
    const filepath = resolveRecordingFilepath(cfg);
    const recorder = new Recorder({
      plan: {
        enabled: cfg.recording.enabled,
        required: cfg.recording.required,
        filepath,
        audioOnly: cfg.recording.audio_only,
      },
      roomName,
      preflight: createS3Preflight({
        region: env.awsRegion ?? cfg.recording.s3_region,
        accessKeyId: env.awsAccessKeyId ?? "",
        secretAccessKey: env.awsSecretAccessKey ?? "",
        bucket: cfg.recording.s3_bucket,
        key: filepath,
      }),
      gateway: new LiveKitEgressGateway({
        livekitUrl: env.livekitUrl ?? "",
        livekitApiKey: env.livekitApiKey ?? "",
        livekitApiSecret: env.livekitApiSecret ?? "",
        s3: {
          accessKeyId: env.awsAccessKeyId ?? "",
          secretAccessKey: env.awsSecretAccessKey ?? "",
          bucket: cfg.recording.s3_bucket,
          region: env.awsRegion ?? cfg.recording.s3_region,
        },
      }),
      log,
    });
    let recording: RecordingResult = { status: "disabled" };
    let recordingError: Error | undefined;
    let recordingTask: Promise<void> = Promise.resolve();
    let interviewRun: Promise<void> = Promise.resolve();
    let activeSession: ManagedSession | undefined;

    // Final-state webhook event (§17). Default to failed; only the clean
    // completion path flips it to job_completed. Emitted once, in `finally`.
    let finalEvent: WebhookEvent = "job_failed";

    try {
      await telemetry.withSpan("interview.room_connect", { job_id: cfg.job_id }, () =>
        ctx.connect(),
      );
      await updateJob({ status: "connected" });
      log.info(
        {
          event: "room_connected",
          assigned_room: roomName,
          connected_room: ctx.room.name,
        },
        "agent connected to room",
      );
      if (ctx.room.name && ctx.room.name !== roomName) {
        log.warn(
          { event: "room_name_mismatch", assigned_room: roomName, connected_room: ctx.room.name },
          "connected room name differs from assigned job room name",
        );
      }

      // Start recording without awaiting it. The greeting used to wait on the
      // S3 preflight and Egress round-trip (~1.4s in production, longer from a
      // laptop). Required failures still reject this promise and close the
      // session; optional failures resolve as status "failed".
      recordingTask = (async () => {
        try {
          const started = await recorder.start();
          recording = started;
          await updateJob({
            egressId: started.egressId,
            recording: started.status,
          });
          if (started.status === "active") metrics.recordingStarted();
          else if (started.status === "failed") metrics.recordingStartFailed();
        } catch (err) {
          recordingError = err instanceof Error ? err : new Error(String(err));
          await activeSession?.close().catch((closeErr: unknown) => {
            log.error(
              { event: "session_close_failed", err: closeErr },
              "failed to close session after required recording failure",
            );
          });
          throw recordingError;
        }
      })();

      const candidateIdentity = candidateIdentityFromParticipantId(cfg.participant_id);
      let interviewEndReason: InterviewEndReason | undefined;
      // One promise bounds the whole interview (room end or duration cap),
      // independent of how many realtime sessions are spun up by reconnects.
      const deadlineMs = interviewDeadlineMs(cfg.duration_minutes);
      const interviewEnded = watchInterviewEnd({
        deadlineMs,
        room: ctx.room,
        durationMinutes: cfg.duration_minutes,
        candidateIdentity,
        absenceGraceMs: env.participantAbsenceGraceMs,
        log,
      }).then((reason) => {
        interviewEndReason = reason;
        return reason;
      });

      const createSession = async (seed: {
        instructions: string;
        chatCtx?: import("@livekit/agents").llm.ChatContext;
        recovered: boolean;
      }): Promise<ManagedSession> => {
        const isReseed = seed.recovered;
        const instructions = seed.instructions;

        const model = createRealtimeModel({
          cfg,
          env,
          instructions,
        });
        const agent = new voice.Agent({
          instructions,
          ...(instructions.includes("checkFollowUpTime") && {
            tools: {
              checkFollowUpTime: llm.tool({
                description: "Check the remaining session time before starting a follow-up or cue.",
                execute: async () => followUpTimeBudget(deadlineMs, env.followUpReserveSeconds ?? 0),
              }),
            },
          }),
          ...(seed.chatCtx ? { chatCtx: seed.chatCtx } : {}),
        });
        const session = new voice.AgentSession({
          llm: model,
          // Realtime models emit audio only after the candidate finishes
          // speaking; the framework's 10s first-frame timeout would otherwise
          // drop the response to any answer longer than ~10s (§8.3).
          forwardAudioIdleTimeout: env.forwardAudioIdleTimeoutMs,
        });
        let reminderSpeech: ReturnType<typeof session.generateReply> | undefined;
        const openingReminder = createOpeningReminder(async () => {
          log.info({ event: "opening_reminder" }, "candidate silent after greeting");
          try {
            const reply = session.generateReply({
              instructions:
                "The candidate has been silent for about ten seconds. Perform the opening check-in specified in your system instructions, then wait for the candidate. Do not ask the first interview question yet.",
            });
            reminderSpeech = reply;
            await reply.waitForPlayout();
          } catch (err) {
            log.warn({ err }, "opening reminder failed");
          } finally {
            reminderSpeech = undefined;
          }
        });
        const stopOpeningReminder = () => {
          openingReminder.candidateSpoke();
          if (reminderSpeech) {
            try {
              reminderSpeech.interrupt();
            } catch (err) {
              log.warn({ err }, "could not interrupt opening reminder");
            }
          }
        };
        session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
          if (ev.newState === "speaking") openingReminder.candidateSpeaking();
          if (ev.newState === "listening") openingReminder.candidateListening();
        });
        session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
          if (ev.isFinal && ev.transcript.trim()) stopOpeningReminder();
        });
        const connectionId = randomUUID();
        session.on(voice.AgentSessionEventTypes.MetricsCollected, (event) => {
          if (event.metrics.type !== "realtime_model_metrics" || !env.aiUsageUrl || !env.aiUsageServiceToken) return;
          const receipt = buildUsageReceipt(event.metrics, {
            jobId: cfg.job_id,
            interviewId: cfg.interview_id,
            connectionId,
            provider: cfg.model_provider,
            model: cfg.model,
            environment: env.aiUsageEnvironment ?? "production",
            billingChannel: env.googleGenaiUseVertexai && cfg.model_provider === "google" ? "vertex" : "direct",
          });
          const delivery = deliverUsage(receipt, {
            url: env.aiUsageUrl, token: env.aiUsageServiceToken, fetchFn: fetch,
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          }).then((delivered) => {
            if (!delivered) {
              log.error({ event: "ai_usage_delivery_failed", receipt }, "AI usage receipt needs reconciliation");
            }
          });
          usageDeliveries.add(delivery);
          void delivery.finally(() => usageDeliveries.delete(delivery));
        });

        // Capture every conversation turn (write-through). Subscribing before
        // start captures the opening line too.
        session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
          const item = ev.item;
          if (item.type !== "message") return;
          const text = item.textContent;
          if (!text) return;
          if (item.role === "user" && text.trim() && text.trim() !== ".") {
            stopOpeningReminder();
          }
          enqueueWrite(() => persistTurn(item.role, text, new Date(ev.createdAt).toISOString()));
        });

        // A fatal close (CloseReason.ERROR) means the plugin exhausted its own
        // retries; treat it as a failure so the ContextManager reseeds.
        let resolveClosed: (outcome: SessionOutcome) => void = () => {};
        const closed = new Promise<SessionOutcome>((resolve) => {
          resolveClosed = resolve;
        });
        session.on(voice.AgentSessionEventTypes.Close, (ev) => {
          openingReminder.close();
          resolveClosed(
            ev.reason === voice.CloseReason.ERROR
              ? { kind: "failed", error: ev.error }
              : { kind: "ended" },
          );
        });

        const managed: ManagedSession = {
          start: async () => {
            if (recordingError) throw recordingError;
            await telemetry.withSpan(
              "interview.session_start",
              { job_id: cfg.job_id, "session.recovered": isReseed },
              () =>
                session.start({
                  agent,
                  room: ctx.room,
                  inputOptions: {
                    participantIdentity: candidateIdentity,
                    closeOnDisconnect: false,
                  },
                }),
            );
            await updateJob({
              status: "in_progress",
              lastActivityAt: new Date().toISOString(),
            });
            log.info({ event: "interview_started", reseed: isReseed }, "realtime session started");

            if (cfg.options.autoStart) {
              ctx
                .waitForParticipant()
                .then(async () => {
                  if (!isReseed) openingReminder.candidateJoined();
                  if (!providerCapabilities.supportsProgrammaticGreeting) {
                    log.info(
                      {
                        event: "programmatic_greeting_skipped",
                        model: cfg.model,
                        reseed: isReseed,
                      },
                      "model does not support programmatic reply generation; waiting for candidate",
                    );
                    return;
                  }
                  const opener = isReseed
                    ? "Continue the interview from where you left off; do not restart or re-introduce yourself."
                    : cfg.greeting_prompt;
                  const greeting = session.generateReply({ instructions: opener });
                  await greeting.waitForPlayout();
                })
                .catch((err: unknown) => log.warn({ err }, "opening greeting failed"));
            }
          },
          // Resolve on whichever happens first: the whole interview ending, or
          // this session closing (fatal -> failed, otherwise ended).
          done: () =>
            Promise.race([closed, interviewEnded.then((): SessionOutcome => ({ kind: "ended" }))]),
          close: async () => {
            await session.close();
          },
        };
        activeSession = managed;
        return managed;
      };

      const recoveryLimits = {
        maxTurns: env.recoveryMaxTurns,
        maxChars: env.recoveryMaxChars,
      };
      const recentTurnsFallback = (): RecoveryTranscriptTurn[] =>
        state.recentTurns.map((turn) => ({
          role: turn.role,
          text: turn.text,
          at: turn.at,
        }));

      const ctxMgr = new ContextManager({
        buildSeed: async (isReseed) => {
          if (!isReseed) {
            return buildSessionSeed(cfg.system_instruction, [], false, recoveryLimits);
          }

          const recovery = await loadRecoverySource({
            jobId: cfg.job_id,
            reader: store,
            fallbackSnapshot: cfg.recovery_snapshot,
            fallbackTranscript: recentTurnsFallback(),
          });
          if (recovery.degraded) {
            log.warn(
              { event: "recovery_context_read_failed", err: recovery.error },
              "using in-memory instruction snapshot and recent turns",
            );
          }

          return buildSessionSeed(
            recovery.snapshot.system_instruction,
            recovery.transcript,
            true,
            recoveryLimits,
          );
        },
        createSession,
        onReconnect: async (attempt) => {
          enqueueWrite(async () => {
            state = { ...state, stats: { ...state.stats, reconnects: attempt } };
            await store.saveInterviewState(state);
          });
          await writeChain; // ensure the bumped state is persisted before reseed reads it
          await updateJob({ status: "reconnecting", reconnects: attempt });
          metrics.providerReconnect(jobLabels);
        },
        maxReconnects: env.reconnectMaxRetries,
        log,
        isAborted: () => recordingError !== undefined,
        abortError: () => recordingError ?? new Error("recording failed"),
      });

      // Swallow a late rejection when the recording failure wins the race and
      // this run is abandoned. Awaiting it below still surfaces the error.
      interviewRun = telemetry.withSpan(
        "interview.session",
        { job_id: cfg.job_id, interview_id: cfg.interview_id },
        () => ctxMgr.run(),
      );
      void interviewRun.catch(() => undefined);

      const winner = await Promise.race([
        interviewRun.then(() => "interview" as const),
        recordingTask.then(() => "recording" as const),
      ]);
      if (winner === "recording") await interviewRun;
      // Required recording can still fail after the interview promise settled
      // (session closed by the failure, or a very short call). Wait so that
      // failure marks the job failed instead of completed.
      await recordingTask;
      log.info(
        {
          event: "interview_ended",
          end_reason: interviewEndReason?.kind ?? "session_closed",
          interview_end_reason: interviewEndReason,
        },
        "room ended or duration reached",
      );

      // The interview is over, but the room may still hold a zombie candidate
      // connection (background tab, locked laptop) that blocks LiveKit's
      // empty-timeout and keeps the room session alive for hours. Delete the
      // room so remaining participants are kicked and room_finished fires.
      // Skip room_disconnected: the room is already gone in that case.
      if (interviewEndReason?.kind !== "room_disconnected") {
        const teardown = await deleteRoomBestEffort({
          roomName,
          livekitUrl: env.livekitUrl,
          livekitApiKey: env.livekitApiKey,
          livekitApiSecret: env.livekitApiSecret,
          log,
        });
        log.info(
          { event: "room_teardown", outcome: teardown, room: roomName },
          "room teardown after interview end",
        );
      }

      await writeChain; // drain pending turn writes before finalizing
      await updateJob({
        status: "completed",
        endedAt: new Date().toISOString(),
      });
      finalEvent = "job_completed";
      metrics.jobCompleted(jobLabels);
      metrics.jobDurationSeconds((Date.now() - jobStartMs) / 1000, jobLabels);
      log.info(
        { event: "job_completed", turns: state.stats.turns, reconnects: state.stats.reconnects },
        "interview completed",
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error({ event: "job_failed", err }, "interview job failed");
      await updateJob({
        status: "failed",
        error: message,
        endedAt: new Date().toISOString(),
      });
      metrics.jobFailed({ ...jobLabels, reason: classifyFailure(message) });
      throw err;
    } finally {
      await writeChain;
      // Recording may still be starting when the interview ends or fails.
      // Settle it so egressId is visible before stop, and so a rejection here
      // cannot escape as an unhandled promise.
      await recordingTask.catch(() => undefined);
      await interviewRun.catch(() => undefined);
      await Promise.allSettled([...usageDeliveries]);

      // Stop the egress (safe: ignores an already-stopped race when the room
      // ended on its own) and reflect the stopped state on the job record.
      if (recording.egressId) {
        await recorder.stop(recording.egressId);
        await updateJob({ recording: "stopped" }).catch((err: unknown) =>
          log.error({ event: "redis_write_failed", err }, "recording-stopped update failed"),
        );
      }

      // Apply the completion TTL so finished interviews stay inspectable then
      // clean up. On a hard crash this never runs, so state persists for recovery.
      await store
        .finalize(cfg.job_id)
        .catch((err: unknown) =>
          log.error({ event: "redis_write_failed", err }, "finalize failed"),
        );

      // Emit exactly one final-state webhook from the durable record (§17).
      // Best-effort: sendWebhook never throws, so it cannot mask the job result.
      const finalRecord = await tracker.get(cfg.job_id);
      if (finalRecord) {
        const delivery = await sendWebhook({
          url: env.webhookUrl,
          event: finalEvent,
          record: finalRecord,
          maxRetries: env.webhookMaxRetries,
          baseMs: env.webhookRetryBaseMs,
          fetchFn: fetch,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          log,
        });
        if (!delivery.delivered && !delivery.skipped) metrics.webhookFailed();
      }
      await telemetry.flush();
    }
  },
});

export function resolveAssignedRoomName(ctx: {
  job?: { id?: string; room?: { name?: string | null } | null } | null;
  room?: { name?: string | null } | null;
}): string {
  const roomName = ctx.job?.room?.name?.trim() || ctx.room?.name?.trim();
  if (roomName) return roomName;

  const jobId = ctx.job?.id?.trim() || "unknown";
  throw new Error(`Cannot resolve LiveKit room name for job ${jobId}`);
}

/**
 * Coarse failure reason for the interview_jobs_failed_total metric label. Kept
 * low-cardinality on purpose — full messages go to logs, not metric labels.
 */
function classifyFailure(message: string): string {
  const m = message.toLowerCase();
  if (m.includes("reconnect attempts exhausted")) return "reconnect_exhausted";
  if (m.includes("s3 preflight") || m.includes("recording")) return "recording";
  if (m.includes("gemini")) return "provider_gated";
  if (m.includes("redis")) return "redis";
  return "error";
}
