export function createOpeningReminder(onReminder: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let candidateSpoke = false;
  let candidateSpeaking = false;
  let reminding = false;
  let closed = false;

  const schedule = () => {
    if (timer || reminding || candidateSpoke || candidateSpeaking || closed) return;
    timer = setTimeout(async () => {
      timer = undefined;
      if (candidateSpoke || candidateSpeaking || closed) return;
      reminding = true;
      try {
        await onReminder();
      } finally {
        reminding = false;
        schedule();
      }
    }, 10000);
  };

  return {
    candidateJoined: schedule,
    candidateSpeaking() {
      candidateSpeaking = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    candidateListening() {
      if (!candidateSpeaking) return;
      candidateSpeaking = false;
      schedule();
    },
    candidateSpoke() {
      candidateSpoke = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
