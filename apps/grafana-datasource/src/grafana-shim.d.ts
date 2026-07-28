declare module "react" {
  type StateSetter<T> = (value: T | ((current: T) => T)) => void;
  const React: {
    createElement(type: unknown, props?: unknown, ...children: unknown[]): unknown;
    useEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
    useState<T>(initial: T | (() => T)): [T, StateSetter<T>];
  };
  export default React;
}
declare module "@grafana/data" {
  export class DataSourceApi<Q, O> { constructor(settings: unknown); }
  export class DataSourcePlugin<T> {
    constructor(source: T);
    setConfigEditor(editor: unknown): this;
    setQueryEditor(editor: unknown): this;
  }
}
declare module "@grafana/runtime" {
  export function getBackendSrv(): {
    datasourceRequest<T = unknown>(request: { url: string; method: string; data?: unknown }): Promise<{ data: T }>;
  };
}
