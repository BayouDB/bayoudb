/** Storage ownership is independent of namespaces and connection identity. */
export type StorageScope = { kind: "deployment" };
export const DEPLOYMENT_STORAGE: StorageScope = { kind: "deployment" };
export type ConnectionInput = {
  name: string;
  host: string;
  port: number;
  secure: boolean;
  database: string;
  username: string;
  password: string;
};
export type StorageConnection = {
  connectionId: string;
  revision: number;
  schemaVersion: number;
  url: string;
  database: string;
  username: string;
  password: string;
};
export type ConnectionView = Omit<ConnectionInput, "password"> & {
  id: string;
  revision: number;
  schemaVersion: number;
};
