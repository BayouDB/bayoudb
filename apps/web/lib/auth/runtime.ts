import "server-only";

import { createBayouAuth, createBayouSessionAuth } from "./better-auth";

function singleton<T>(create: () => T) {
  let value: T | undefined;
  return () => {
    value ??= create();
    return value;
  };
}

export const getAuth = singleton(createBayouAuth);
export const getSessionAuth = singleton(createBayouSessionAuth);

