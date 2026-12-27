import { geometry, Video } from "./machineState";

/** Measure single instructions only. A raster position cannot count whole frames. */
export class StepClock {
  private start?: number;
  private total = 0;
  private delta?: number;

  begin(line?: number, cycle?: number, video: Video = false) {
    this.start = this.position(line, cycle, video);
  }

  private position(line?: number, cycle?: number, video: Video = false) {
    const { width, lines } = geometry(video);
    if (line === undefined || cycle === undefined || line < 0 || cycle < 0 || line >= lines || cycle >= width)
      return undefined;
    return line * width + cycle;
  }

  reset() {
    this.total = 0;
    this.delta = this.start = undefined;
  }

  finish(line: number | undefined, cycle: number | undefined, video: Video) {
    const { width, lines } = geometry(video);
    const end = this.position(line, cycle, video);
    if (end === undefined || this.start === undefined) return this.reset();
    const frame = width * lines;
    const cost = (frame + end - this.start) % frame;
    this.start = undefined;
    if (!cost || cost > 500) return this.reset();
    this.delta = cost;
    this.total += cost;
  }

  display(cycle: number, video: Video) {
    const { width } = geometry(video);
    if (cycle < 0 || cycle >= width) return "";
    const delta = this.delta;
    const crossed = delta ? Math.ceil((delta - cycle) / width) : 0;
    const lines = crossed > 0 ? "  +" + crossed + (crossed === 1 ? " line" : " lines") : "";
    return (delta ? "  +" + delta + " cyc" + lines : "") + "  " + (width - cycle) + " left  Σ " + this.total;
  }
}
