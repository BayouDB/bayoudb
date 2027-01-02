declare module "react" {
  type StateSetter<T> = (value: T | ((current: T) => T)) => void;
  const React: {
    // The component overload is what type-checks every `h(Component, props)`
    // call in the editors: `key` is React's own, so it is allowed beside props.
    createElement<P>(type: (props: P) => unknown, props: P & { key?: string | number }, ...children: unknown[]): unknown;
    createElement(type: string, props?: unknown, ...children: unknown[]): unknown;
    useLayoutEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
    useEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
    useState<T>(initial: T | (() => T)): [T, StateSetter<T>];
    useRef<T>(initial: T): { current: T };
  };
  export default React;
}
// Grafana shares @grafana/ui with plugins through its SystemJS import map, so
// the plugin externalizes it and declares only the surface it uses. These prop
// names mirror grafana-ui at the pinned 12.4.6 runtime
// (packages/grafana-ui/src/components/Combobox/Combobox.tsx,
// components/Forms/InlineField.tsx). Combobox accepts no `aria-label`, only
// `id`/`aria-labelledby`, so each one is labelled by a real element.
declare module "@grafana/ui" {
  export type ComboboxOption<T extends string | number = string> = {
    value: T;
    label?: string;
    description?: string;
    group?: string;
  };
  export type ComboboxProps<T extends string | number = string> = {
    options: Array<ComboboxOption<T>>;
    value?: T | ComboboxOption<T> | null;
    onChange(option: ComboboxOption<T>): void;
    id?: string;
    placeholder?: string;
    disabled?: boolean;
    loading?: boolean;
    createCustomValue?: boolean;
    invalid?: boolean;
    width?: number | "auto";
    minWidth?: number;
    maxWidth?: number;
    prefixIcon?: "chart-line" | "calculator-alt";
  };
  export type InlineFieldProps = {
    label?: string;
    labelWidth?: number | "auto";
    tooltip?: string;
    disabled?: boolean;
    grow?: boolean;
    transparent?: boolean;
  };
  export type DrawerProps = {
    title?: string;
    subtitle?: string;
    /** sm = 25vw/384px, md = 50vw/568px, lg = 75vw/744px. */
    size?: "sm" | "md" | "lg";
    closeOnMaskClick?: boolean;
    onClose(): void;
  };
  export type FilterInputProps = {
    value: string;
    onChange(value: string): void;
    placeholder?: string;
    autoFocus?: boolean;
    width?: number;
    /** Defaults to true, which regex-escapes the emitted value. */
    escapeRegex?: boolean;
  };
  export type IconButtonProps = {
    name: string;
    /** Doubles as the accessible name. */
    tooltip: string;
    size?: "sm" | "md" | "lg";
    variant?: "primary" | "secondary" | "destructive";
    disabled?: boolean;
    onClick(): void;
  };
  export function Combobox(props: ComboboxProps<string>): unknown;
  export function InlineField(props: InlineFieldProps): unknown;
  export function Drawer(props: DrawerProps): unknown;
  export function FilterInput(props: FilterInputProps): unknown;
  export function IconButton(props: IconButtonProps): unknown;
  export function Icon(props: { name: "chart-line" | "calculator-alt"; title?: string; size?: "sm" | "md" }): unknown;
  export function Tooltip(props: { content: string; placement?: "left"; interactive?: boolean }): unknown;
}
declare module "@grafana/data" {
  export type ScopedVars = Record<string, { text?: unknown; value: any }>;
  export type MetricFindValue = { text: string; value?: string; expandable?: boolean };
  export class DataSourceApi<Q, O> { constructor(settings: unknown); }
  export class CustomVariableSupport<D, Q> { getType(): string; }

  export class DataSourcePlugin<T> {
    constructor(source: T);
    setConfigEditor(editor: unknown): this;
    setQueryEditor(editor: unknown): this;
  }
}
declare module "@grafana/runtime" {
  export type BackendSrv = {
    datasourceRequest<T = unknown>(request: { url: string; method: string; data?: unknown }): Promise<{ data: T }>;
  };
  export function getBackendSrv(): BackendSrv;
  export type TemplateSrv = {
    replace(value: string, scopedVars?: import("@grafana/data").ScopedVars, format?: string | ((value: string | string[] | number) => string)): string;
    getVariables(): Array<{ name: string; label?: string; type: string }>;
  };
  export function getTemplateSrv(): TemplateSrv;
}
