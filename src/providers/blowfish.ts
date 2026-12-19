// Blowfish CBC decryption for Deezer's BF_CBC_STRIPE audio.
// On Cloudflare Workers the module's Wasm binary is imported statically in
// worker.ts (dynamic WebAssembly.compile is disallowed in Workers), while Node
// dev/tests use the pure-JS implementation.

import { createJsStripeDecryptor } from "./blowfish-js.js";

// Fixed scratch offsets in the Wasm module's initial 128 KiB memory. Static
// tables live near offset 1024 and the stack sits around 64 KiB, so keep
// buffers above it.
const KEY_PTR = 100000;
const IN_PTR = 101024;
const OUT_PTR = 103072;

interface BlowfishExports {
  memory: WebAssembly.Memory;
  bf_set_key(keyPtr: number, keyLen: number): void;
  bf_decrypt_cbc(inPtr: number, outPtr: number, blocks: number): void;
}

let wasmModule: WebAssembly.Module | undefined;

/** Called once from the Workers entrypoint with the statically imported module. */
export function setBlowfishWasmModule(module: WebAssembly.Module): void {
  wasmModule = module;
}

export type StripeDecryptor = (block: Uint8Array) => Uint8Array;

/** Creates a CBC stripe decryptor for the given 16-byte (char-code) key. */
export async function createDeezerDecryptor(key: string): Promise<StripeDecryptor> {
  if (wasmModule) {
    const instance = new WebAssembly.Instance(wasmModule, {});
    const ex = instance.exports as unknown as BlowfishExports;
    const memory = new Uint8Array(ex.memory.buffer);
    const keyBytes = Uint8Array.from(key, (ch) => ch.charCodeAt(0) & 0xff);
    memory.set(keyBytes, KEY_PTR);
    ex.bf_set_key(KEY_PTR, keyBytes.length);
    return (block: Uint8Array): Uint8Array => {
      memory.set(block, IN_PTR);
      ex.bf_decrypt_cbc(IN_PTR, OUT_PTR, block.length >> 3);
      return memory.slice(OUT_PTR, OUT_PTR + block.length);
    };
  }
  const decrypt = createJsStripeDecryptor(key);
  return (block: Uint8Array): Uint8Array => {
    const output = new Uint8Array(block.length);
    decrypt(block, output);
    return output;
  };
}
