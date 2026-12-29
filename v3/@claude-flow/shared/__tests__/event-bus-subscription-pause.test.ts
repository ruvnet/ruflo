import { describe, it, expect } from 'vitest';
import { EventBus } from '../src/core/event-bus.js';

describe('EventBus subscription pause/resume', () => {
  it('skips a paused subscription on emit() while other active subscriptions still receive events', () => {
    const bus = new EventBus();
    const pausedSeen: string[] = [];
    const activeSeen: string[] = [];

    const pausedSub = bus.on<string>('x', (event) => {
      pausedSeen.push(event.payload);
    });
    bus.on<string>('x', (event) => {
      activeSeen.push(event.payload);
    });

    bus.emit('x', 'a');
    pausedSub.pause();
    expect(pausedSub.isActive()).toBe(false);

    bus.emit('x', 'b');

    expect(pausedSeen).toEqual(['a']);
    expect(activeSeen).toEqual(['a', 'b']);
  });

  it('skips a paused subscription on emitAsync() and restores delivery on resume()', async () => {
    const bus = new EventBus();
    const pausedSeen: string[] = [];
    const activeSeen: string[] = [];

    const pausedSub = bus.subscribe<string>({ types: ['x'] }, async (event) => {
      pausedSeen.push(event.payload);
    });
    bus.subscribe<string>({ types: ['x'] }, async (event) => {
      activeSeen.push(event.payload);
    });

    await bus.emitAsync('x', 'a');
    pausedSub.pause();
    expect(pausedSub.isActive()).toBe(false);

    await bus.emitAsync('x', 'b');
    expect(pausedSeen).toEqual(['a']);
    expect(activeSeen).toEqual(['a', 'b']);

    pausedSub.resume();
    expect(pausedSub.isActive()).toBe(true);

    await bus.emitAsync('x', 'c');
    expect(pausedSeen).toEqual(['a', 'c']);
    expect(activeSeen).toEqual(['a', 'b', 'c']);
  });

  it('respects pause() and resume() for wildcard subscriptions', () => {
    const bus = new EventBus();
    const wildcardSeen: string[] = [];
    const specificSeen: string[] = [];

    const wildcardSub = bus.subscribe<string>({}, (event) => {
      wildcardSeen.push(event.payload);
    });
    bus.on<string>('x', (event) => {
      specificSeen.push(event.payload);
    });

    bus.emit('x', 'a');
    wildcardSub.pause();
    bus.emit('x', 'b');
    wildcardSub.resume();
    bus.emit('x', 'c');

    expect(wildcardSeen).toEqual(['a', 'c']);
    expect(specificSeen).toEqual(['a', 'b', 'c']);
  });

  it('keeps unsubscribe() and off() removing handlers permanently', () => {
    const bus = new EventBus();
    const unsubSeen: string[] = [];
    const offSeen: string[] = [];
    const offHandler = (event: { payload: string }) => {
      offSeen.push(event.payload);
    };

    const unsub = bus.on<string>('x', (event) => {
      unsubSeen.push(event.payload);
    });
    bus.on<string>('x', offHandler);

    bus.emit('x', 'a');
    unsub.unsubscribe();
    unsub.resume();
    bus.off('x', offHandler);
    bus.emit('x', 'b');

    expect(unsub.isActive()).toBe(false);
    expect(unsubSeen).toEqual(['a']);
    expect(offSeen).toEqual(['a']);
  });

  it('prunes removed subscriptions on off() so re-subscribing the same handler respects pause()', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    const handler = (event: { payload: string }) => {
      seen.push(event.payload);
    };

    const firstSub = bus.on<string>('x', handler);
    bus.off('x', handler);

    const secondSub = bus.on<string>('x', handler);
    secondSub.pause();
    firstSub.resume();
    bus.emit('x', 'while-paused');

    expect(seen).toEqual([]);

    secondSub.resume();
    bus.emit('x', 'after-resume');
    expect(seen).toEqual(['after-resume']);
  });
});
