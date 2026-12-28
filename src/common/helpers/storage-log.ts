import { createHash } from "crypto";

/**
 * What a log line may say about stored files. A storage key names the company, the record and often
 * the file, and a signed link opens the file, so neither is ever written to a log or a trace.
 */

const REF_PREFIX = "ref:";
const HIDDEN = "[hidden]";

/** Query parameters that carry a storage key. */
const KEY_PARAMS = new Set(["key", "s3key", "storagekey", "filepath"]);
/** Query parameters of a signed link, and the file name asked for with one. */
const HIDDEN_PARAMS = /^(filename|sig|signature|awsaccesskeyid|x-amz-.+)$/;
/** A value that is itself a signed link. */
const SIGNED_LINK = /\/s3\/objects\/|[?&](sig|signature|x-amz-signature)=/i;

/**
 * A short reference to a storage key, folder or link: the same input always gives the same
 * reference, so log lines about one file can be matched, and the input cannot be read back.
 */
export function storageRef(value: string): string {
  if (/^ref:[0-9a-f]{12}$/.test(value)) return value;
  return `${REF_PREFIX}${createHash("sha256").update(value).digest("hex").slice(0, 12)}`;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

/**
 * A request address, or a text that contains one, as it may be logged: object tokens and storage
 * keys become their `storageRef`, signatures and file names are hidden, everything else is unchanged.
 */
export function redactStorageUrl(text: string): string {
  if (!text) return text;
  return text
    .replace(/(\/s3\/objects\/)([^/?#\s]+)/gi, (_match, path: string, token: string) => path + storageRef(token))
    .replace(/([?&])([^=&#\s]+)=([^&#\s]*)/g, (match, separator: string, name: string, value: string) => {
      const plainName = decode(name).toLowerCase().replace(/\[.*$/, "");
      const plainValue = decode(value);
      if (!plainValue) return match;
      if (KEY_PARAMS.has(plainName) || SIGNED_LINK.test(plainValue)) {
        return `${separator}${name}=${storageRef(plainValue)}`;
      }
      return HIDDEN_PARAMS.test(plainName) ? `${separator}${name}=${HIDDEN}` : match;
    });
}

/**
 * The error to log for a request whose address carries a storage key: its message can repeat the
 * address ("Cannot GET <address>"). The same error when there is nothing to hide.
 */
export function redactErrorUrl<E>(error: E, url: string): E {
  if (!(error instanceof Error) || !url) return error;
  const redacted = redactStorageUrl(url);
  if (redacted === url || !`${error.message}${error.stack ?? ""}`.includes(url)) return error;
  const loggable = new Error(error.message.split(url).join(redacted));
  loggable.name = error.name;
  loggable.stack = error.stack?.split(url).join(redacted);
  return loggable as E;
}

/**
 * The error to log for a failed storage call. The provider's own error can carry the key, the
 * bucket address or a signed link in its message and properties, so only its name, code, HTTP
 * status, missing encryption key ids and stack frames are kept. Log this; throw the original.
 */
export function loggableStorageError(error: unknown): Error {
  const source = (error ?? {}) as Record<string, any>;
  const name = typeof source.name === "string" ? source.name : "UnknownError";
  const code = source.code ?? source.Code;
  const status = source.$metadata?.httpStatusCode ?? source.statusCode;
  const details = [
    ...(code !== undefined && code !== name ? [`code ${String(code)}`] : []),
    ...(status !== undefined ? [`status ${String(status)}`] : []),
    ...(Array.isArray(source.keyIds) && source.keyIds.length ? [`encryption key ${source.keyIds.join(", ")}`] : []),
  ];

  const loggable = new Error(details.length ? `${name} (${details.join(", ")})` : name);
  loggable.name = name;
  const frames = (typeof source.stack === "string" ? source.stack : "")
    .split("\n")
    .filter((line: string) => /^\s+at /.test(line));
  loggable.stack = [loggable.message, ...frames].join("\n");
  return loggable;
}
