const MAX_SENTENCE_CHARS = 600;
const ABBREVIATION = /(?:^|\s)(?:[A-Z]|Mr|Mrs|Ms|Dr|St|Capt|Lt|No|approx|vs|etc|e\.g|i\.e|[A-Z]\.[A-Z])\.$/i;

export function splitSentences(text: string): string[] {
  const merged: string[] = [];
  for (const part of text.split(/(?<=[.!?])\s+|\n+/).map((piece) => piece.trim()).filter(Boolean)) {
    const previous = merged.at(-1);
    if (previous !== undefined && (ABBREVIATION.test(previous) || /^[a-z]/.test(part))) merged[merged.length - 1] = `${previous} ${part}`;
    else merged.push(part);
  }
  return merged.flatMap((sentence) => {
    const pieces: string[] = [];
    let rest = sentence;
    while (rest.length > MAX_SENTENCE_CHARS) {
      const cut = rest.lastIndexOf(' ', MAX_SENTENCE_CHARS);
      const at = cut > 0 ? cut : MAX_SENTENCE_CHARS;
      pieces.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    return rest ? [...pieces, rest] : pieces;
  });
}

const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=';

// Plays sentences as they are synthesized, fetching the next while the current one plays.
export class Speaker {
  private element?: HTMLAudioElement;
  private generation = 0;
  private finish?: () => void;
  private fetches = new AbortController();

  constructor(private readonly fetchAudio: (text: string, signal: AbortSignal) => Promise<Blob>) {}

  // Call from a user gesture: some browsers only let an element that started in a gesture play later.
  unlock(): void {
    const element = this.audio();
    element.src = SILENCE;
    void element.play().catch(() => undefined);
  }

  async speak(text: string): Promise<void> {
    const generation = ++this.generation;
    const { signal } = this.fetches;
    const sentences = splitSentences(text);
    const fetch = (sentence: string) => { const pending = this.fetchAudio(sentence, signal); pending.catch(() => undefined); return pending; };
    let next = sentences.length ? fetch(sentences[0]) : undefined;
    for (let index = 0; index < sentences.length; index++) {
      let blob: Blob;
      try { blob = await next!; } catch (error) {
        if (generation !== this.generation) return;
        throw error;
      }
      if (generation !== this.generation) return;
      next = index + 1 < sentences.length ? fetch(sentences[index + 1]) : undefined;
      await this.play(blob);
      if (generation !== this.generation) return;
    }
  }

  stop(): void {
    this.generation++;
    this.fetches.abort();
    this.fetches = new AbortController();
    this.element?.pause();
    this.finish?.();
  }

  private audio(): HTMLAudioElement {
    return this.element ??= new Audio();
  }

  private play(blob: Blob): Promise<void> {
    const element = this.audio();
    const url = URL.createObjectURL(blob);
    return new Promise<void>((resolve, reject) => {
      this.finish = resolve;
      element.onended = () => resolve();
      element.onerror = () => reject(new Error('Could not play the reply'));
      element.src = url;
      element.play().catch(reject);
    }).finally(() => {
      this.finish = undefined;
      element.onended = null;
      element.onerror = null;
      URL.revokeObjectURL(url);
    });
  }
}
