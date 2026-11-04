export class JsonLineParser {
  private buffer = Buffer.alloc(0);
  private discardingOversizedLine = false;
  constructor(private readonly maximumBytes: number, private readonly onValue: (value: unknown) => void) {}

  write(chunk: Buffer): void {
    if (this.discardingOversizedLine) {
      const newline = chunk.indexOf(0x0a);
      if (newline < 0) return;
      this.discardingOversizedLine = false;
      chunk = chunk.subarray(newline + 1);
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) break;
      const line = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      this.parse(line);
    }
    if (this.buffer.length > this.maximumBytes) {
      this.onValue({ type: 'parse_error', reason: 'line_too_large', bytes: this.buffer.length });
      this.buffer = Buffer.alloc(0);
      this.discardingOversizedLine = true;
    }
  }

  end(): void {
    if (!this.discardingOversizedLine && this.buffer.length) this.parse(this.buffer);
    this.buffer = Buffer.alloc(0);
    this.discardingOversizedLine = false;
  }

  private parse(line: Buffer): void {
    if (!line.length) return;
    if (line.length > this.maximumBytes) {
      this.onValue({ type: 'parse_error', reason: 'line_too_large', bytes: line.length });
      return;
    }
    const raw = line.toString('utf8');
    try { this.onValue(JSON.parse(raw) as unknown); }
    catch { this.onValue({ type: 'raw_stdout', text: raw }); }
  }
}
