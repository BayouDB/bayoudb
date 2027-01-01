export function queryAddress(
  address = "127.0.0.1:9091",
  trustedProxy?: string,
) {
  if (
    !/^(127\.0\.0\.1|localhost|\[::1\]):[0-9]+$/.test(address) &&
    trustedProxy !== "true"
  )
    throw Error("Non-loopback gRPC requires BAYOU_TRUSTED_TLS_PROXY=true");
  return address;
}
