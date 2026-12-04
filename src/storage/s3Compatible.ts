/**
 * Lightweight S3 / Cloudflare R2 / GCS (S3-compatible) storage provider
 * using Node's built-in `node:crypto` AWS SigV4 signing + `fetch` (zero external SDK deps).
 */
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";
import type { StorageProviderConfig } from "../types.js";
import { EXIT_COMMAND, EXIT_USAGE, RereelError } from "../utils.js";
import type { ResolveAssetOptions, StorageProvider, StoreAssetOptions } from "./provider.js";

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export class S3CompatibleStorageProvider implements StorageProvider {
  readonly name: string;
  private readonly bucket: string;
  private readonly endpoint: string;
  private readonly region: string;
  private readonly prefix: string;
  private readonly accessKeyEnv: string;
  private readonly secretKeyEnv: string;

  constructor(name: string, cfg: StorageProviderConfig) {
    this.name = name;
    if (!cfg.bucket) {
      throw new RereelError(`Storage provider "${name}" requires "bucket"`, EXIT_USAGE);
    }
    this.bucket = cfg.bucket;
    const endpoint = cfg.endpoint?.replace(/\/+$/, "");
    const awsEndpoint = endpoint && new URL(endpoint).hostname.match(
      /^s3(?:-fips)?(?:\.dualstack)?(?:[.-]([a-z]{2}(?:-[a-z0-9]+)+-\d+))?\.amazonaws\.com(?:\.cn)?$/,
    );
    const explicitRegion = cfg.region === "auto" ? undefined : cfg.region;
    this.region = explicitRegion ?? (endpoint && !awsEndpoint ? "auto" : awsEndpoint?.[1] || "us-east-1");
    this.endpoint = endpoint || `https://s3.${this.region}.amazonaws.com`;
    this.prefix = (cfg.prefix ?? "rereel").replace(/^\/+|\/+$/g, "");
    this.accessKeyEnv = cfg.accessKeyEnv ?? "AWS_ACCESS_KEY_ID";
    this.secretKeyEnv = cfg.secretKeyEnv ?? "AWS_SECRET_ACCESS_KEY";
  }

  private credentials(): { accessKey: string; secretKey: string } {
    const accessKey = process.env[this.accessKeyEnv];
    const secretKey = process.env[this.secretKeyEnv];
    if (!accessKey || !secretKey) {
      throw new RereelError(
        `Missing S3 credentials in env vars ${this.accessKeyEnv} / ${this.secretKeyEnv}`,
        EXIT_USAGE,
      );
    }
    return { accessKey, secretKey };
  }

  private signedHeaders(method: string, url: URL, payloadHash: string): Record<string, string> {
    const { accessKey, secretKey } = this.credentials();
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const host = url.host;
    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const canonicalRequest = [
      method,
      url.pathname,
      url.searchParams.toString(),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
    const kDate = hmac(`AWS4${secretKey}`, dateStamp);
    const kRegion = hmac(kDate, this.region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

    return {
      host,
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }

  private urlForKey(key: string): URL {
    return new URL(`${this.endpoint}/${this.bucket}/${key.replace(/^\/+/, "")}`);
  }

  async store(options: StoreAssetOptions): Promise<string> {
    const ext = extname(options.localPath).toLowerCase();
    const key = `${this.prefix}/${options.sha256.slice(0, 2)}/${options.sha256}${ext}`;
    const body = readFileSync(options.localPath);
    const payloadHash = sha256Hex(body);
    const url = this.urlForKey(key);
    const headers = this.signedHeaders("PUT", url, payloadHash);
    const resp = await fetch(url, { method: "PUT", headers, body });
    if (!resp.ok) {
      throw new RereelError(`S3 PUT failed (${resp.status}): ${await resp.text()}`, EXIT_COMMAND);
    }
    return `s3://${this.bucket}/${key}`;
  }

  async resolve(options: ResolveAssetOptions): Promise<void> {
    const match = options.uri.match(/^s3:\/\/([^/]+)\/(.+)$/);
    if (!match) {
      throw new RereelError(`Invalid s3 URI: ${options.uri}`, EXIT_USAGE);
    }
    const [, bucket, key] = match;
    const url = new URL(`${this.endpoint}/${bucket}/${key}`);
    const payloadHash = sha256Hex("");
    const headers = this.signedHeaders("GET", url, payloadHash);
    const resp = await fetch(url, { method: "GET", headers });
    if (!resp.ok) {
      throw new RereelError(`S3 GET failed (${resp.status}) for ${options.uri}`, EXIT_COMMAND);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    mkdirSync(dirname(options.destPath), { recursive: true });
    writeFileSync(options.destPath, buf);
  }
}
