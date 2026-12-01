/**
 * bonjour-service 是可选依赖（mDNS 局域网发现）。
 * 未安装时 discovery.ts 会动态 import 并静默降级，但 TypeScript 仍需类型声明。
 */
declare module 'bonjour-service' {
  export class Bonjour {
    publish(opts: {
      name: string;
      type: string;
      protocol?: string;
      port: number;
      txt?: Record<string, string>;
    }): { stop: (cb?: () => void) => void };
    destroy(): void;
  }
  const mod: { Bonjour: typeof Bonjour; default?: { Bonjour: typeof Bonjour } };
  export default mod;
}
