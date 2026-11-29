import { describe, expect, it } from 'vitest';
import { xxh3Hex } from './xxh3';

/** `github.com/zeebo/xxh3` `Hash` of bytes (i·131 + 7) mod 251, by length: every length path. */
const VECTORS: readonly (readonly [number, string])[] = [
  [0, '2d06800538d394c2'],
  [1, '4c5cca45d0f4811f'],
  [2, '29c60963cbfa4e6e'],
  [3, 'd079cb72d5dc8fe3'],
  [4, '142fa07b01613ee8'],
  [7, 'ec4a4326fcd139a4'],
  [8, '9f1975fc585fd927'],
  [9, '6bf0116fadb4b711'],
  [15, '108950420e02d72b'],
  [16, '945d7a2e39182d35'],
  [17, 'd1539aca118a0247'],
  [31, 'f6e58522d7379f19'],
  [32, 'e693bfc80e1097ba'],
  [33, 'a9bad88fefead863'],
  [64, 'bb80e57b72b853f5'],
  [65, '6e8bfcc8e0825a34'],
  [96, 'f8670cd3f4926336'],
  [97, 'ddf5917c7b3c0b0c'],
  [127, 'fb6036b3db74a75e'],
  [128, '2edf21e7a54f582c'],
  [129, '8bf7e91c7eb2f2d6'],
  [150, 'e37d536e4d0a1d0a'],
  [239, 'd370894bc340d804'],
  [240, '0c9860844b0ad495'],
  [241, '246c5fe4ed1436a3'],
  [500, '0f4173622aa4faa0'],
  [1023, '6ce6170ec6623387'],
  [1024, '0b662daec235d4ca'],
  [1025, '13d178f3e2b48e9e'],
  [2048, '9fe4fe6af7adb92a'],
  [3000, 'a279279c194c2d82'],
];

describe('unit:xxh3', () => {
  it('equals the Go hash on every length path', () => {
    for (const [n, hex] of VECTORS) {
      const b = new Uint8Array(n);
      for (let i = 0; i < n; i++) b[i] = (i * 131 + 7) % 251;
      expect(xxh3Hex(b), `length ${String(n)}`).toBe(hex);
    }
  });

  it('hashes a canonical label pair as the Go keyhash does', () => {
    expect(xxh3Hex('instanceÿaÿ'.replace(/ÿ/g, '￿'))).not.toBe('');
    const bytes = new Uint8Array([...new TextEncoder().encode('instance'), 0xff, 0x61, 0xff]);
    expect(xxh3Hex(bytes)).toBe('6960f04d8744ed1a');
  });
});
