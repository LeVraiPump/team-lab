// Node's process, as far as the engine and Showdown use it in the browser
export const process = globalThis.process || { env: {}, argv: [], platform: 'browser', version: 'v20', versions: {}, cwd: () => '/', nextTick: (f, ...a) => Promise.resolve().then(() => f(...a)), hrtime: Object.assign(() => [0, 0], { bigint: () => 0n }), memoryUsage: () => ({}), on() {}, emit() {}, exit() {} };
