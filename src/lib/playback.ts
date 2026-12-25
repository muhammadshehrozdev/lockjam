import { useEffect, useState, useSyncExternalStore } from "react";
import { PLAY_SECONDS, type Clock } from "./road-scene";

/** Drives the animation. Lives outside React state so only what moves re-renders. */
export class Playback {
  private clock: Clock = { start: 0, end: 1 };
  private time = 0;
  private playing = false;
  private frame = 0;
  private last = 0;
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  getTime = () => this.time;
  isPlaying = () => this.playing;

  load(clock: Clock, options: { time: number; play: boolean }) {
    this.clock = clock;
    this.time = options.time;
    if (options.play) this.play();
    else this.pause();
    this.notify();
  }

  /** Keeps the current moment when only the length changes, as when a slider moves. */
  resize(clock: Clock) {
    const progress = (this.time - this.clock.start) / (this.clock.end - this.clock.start);
    this.clock = clock;
    this.time = clock.start + progress * (clock.end - clock.start);
    this.notify();
  }

  play() {
    if (this.playing) return;
    this.playing = true;
    this.last = performance.now();
    this.frame = requestAnimationFrame(this.tick);
    this.notify();
  }

  pause() {
    this.playing = false;
    cancelAnimationFrame(this.frame);
    this.notify();
  }

  seek(time: number) {
    this.pause();
    this.time = Math.min(this.clock.end, Math.max(this.clock.start, time));
    this.notify();
  }

  private tick = (now: number) => {
    // A hidden tab stops frames; the cap keeps the clock from jumping afterwards.
    const elapsed = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    const length = this.clock.end - this.clock.start;
    this.time += (elapsed * length) / PLAY_SECONDS;
    if (this.time >= this.clock.end) this.time = this.clock.start;
    this.notify();
    this.frame = requestAnimationFrame(this.tick);
  };

  private notify() {
    for (const listener of this.listeners) listener();
  }
}

export function usePlaybackTime(playback: Playback): number {
  return useSyncExternalStore(playback.subscribe, playback.getTime, playback.getTime);
}

export function useIsPlaying(playback: Playback): boolean {
  return useSyncExternalStore(playback.subscribe, playback.isPlaying, playback.isPlaying);
}

/** The width of an element, kept up to date. */
export function useWidth(initial: number): [number, (element: HTMLElement | null) => void] {
  const [width, setWidth] = useState(initial);
  const [element, setElement] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [width, setElement];
}
