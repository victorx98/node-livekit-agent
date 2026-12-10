import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpeningReminder } from "./openingReminder.js";

describe("opening reminder", () => {
  afterEach(() => vi.useRealTimers());

  it("checks in every ten seconds of continued silence", async () => {
    vi.useFakeTimers();
    const remind = vi.fn(async () => {});
    const reminder = createOpeningReminder(remind);
    reminder.candidateJoined();
    await vi.advanceTimersByTimeAsync(9999);
    expect(remind).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(remind).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10000);
    expect(remind).toHaveBeenCalledTimes(2);
  });

  it("cancels when the candidate speaks or the session closes", () => {
    vi.useFakeTimers();
    const remind = vi.fn(async () => {});
    const earlySpeech = createOpeningReminder(remind);
    earlySpeech.candidateSpoke();
    earlySpeech.candidateJoined();
    const laterSpeech = createOpeningReminder(remind);
    laterSpeech.candidateJoined();
    laterSpeech.candidateSpoke();
    const closed = createOpeningReminder(remind);
    closed.candidateJoined();
    closed.close();
    closed.candidateJoined();
    vi.advanceTimersByTime(10000);
    expect(remind).not.toHaveBeenCalled();
  });

  it("resumes after an untranscribed noise event without permanently cancelling", async () => {
    vi.useFakeTimers();
    const remind = vi.fn(async () => {});
    const reminder = createOpeningReminder(remind);
    reminder.candidateJoined();
    await vi.advanceTimersByTimeAsync(5000);
    reminder.candidateSpeaking();
    await vi.advanceTimersByTimeAsync(15000);
    expect(remind).not.toHaveBeenCalled();
    reminder.candidateListening();
    await vi.advanceTimersByTimeAsync(10000);
    expect(remind).toHaveBeenCalledOnce();
  });

  it("waits for a reminder to finish before counting the next ten seconds", async () => {
    vi.useFakeTimers();
    let finishReminder: () => void = () => {};
    const remind = vi.fn(
      () => new Promise<void>((resolve) => { finishReminder = resolve; }),
    );
    const reminder = createOpeningReminder(remind);
    reminder.candidateJoined();
    await vi.advanceTimersByTimeAsync(10000);
    expect(remind).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10000);
    expect(remind).toHaveBeenCalledOnce();
    finishReminder();
    await vi.advanceTimersByTimeAsync(10000);
    expect(remind).toHaveBeenCalledTimes(2);
    reminder.close();
    finishReminder();
  });

  it("does not repeat after the candidate speaks during a reminder", async () => {
    vi.useFakeTimers();
    let finishReminder: () => void = () => {};
    const remind = vi.fn(
      () => new Promise<void>((resolve) => { finishReminder = resolve; }),
    );
    const reminder = createOpeningReminder(remind);
    reminder.candidateJoined();
    await vi.advanceTimersByTimeAsync(10000);
    reminder.candidateSpoke();
    finishReminder();
    await vi.advanceTimersByTimeAsync(30000);
    expect(remind).toHaveBeenCalledOnce();
  });
});
