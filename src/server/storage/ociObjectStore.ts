import { createRequire } from "node:module";
import type { Readable } from "node:stream";
import { assertValidObjectKey, type ObjectInfo, type ObjectStore } from "./objectStore.js";

/**
 * Plan 21: OCI Object Storage, signed in as the VM itself (instance principal). The VM is allowed
 * into one bucket by an IAM policy, so no API keys are stored on the server.
 *
 * The SDK is imported lazily, so a relay with STORAGE_BACKEND=off never loads it.
 */
export interface OciObjectStoreOptions {
  bucket: string;
  /** Tenancy namespace; looked up once when not given. */
  namespace?: string | null;
  /** e.g. "ap-singapore-1"; defaults to the VM's own region. */
  region?: string | null;
}

/** Custom metadata key holding the SHA-256 we computed before upload. */
const SHA_META_KEY = "sha256";

const nodeRequire = createRequire(import.meta.url);

type ObjectStorageClient = import("oci-objectstorage").ObjectStorageClient;

export function createOciObjectStore(options: OciObjectStoreOptions): ObjectStore {
  let ready: Promise<{ client: ObjectStorageClient; namespaceName: string }> | null = null;

  const connect = () => {
    ready ??= (async () => {
      // The OCI SDK is CommonJS. require() returns the real exports object; a dynamic import()
      // can hide named exports behind `default` ("... is not a constructor").
      const common = nodeRequire("oci-common") as typeof import("oci-common");
      const objectStorage = nodeRequire("oci-objectstorage") as typeof import("oci-objectstorage");
      const provider = await new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
      const client = new objectStorage.ObjectStorageClient({ authenticationDetailsProvider: provider });
      if (options.region) {
        client.regionId = options.region;
      }
      const namespaceName =
        options.namespace || (await client.getNamespace({})).value;
      return { client, namespaceName };
    })().catch((error: unknown) => {
      // Don't cache a failed sign-in: the next job tries again.
      ready = null;
      throw error;
    });
    return ready;
  };

  const isNotFound = (error: unknown) => (error as { statusCode?: number }).statusCode === 404;

  return {
    location: `oci://${options.bucket}`,

    async put(key, body: Readable, meta) {
      assertValidObjectKey(key);
      const { client, namespaceName } = await connect();
      await client.putObject({
        namespaceName,
        bucketName: options.bucket,
        objectName: key,
        contentLength: meta.size,
        putObjectBody: body,
        opcMeta: { [SHA_META_KEY]: meta.sha256 }
      });
    },

    async get(key) {
      assertValidObjectKey(key);
      const { client, namespaceName } = await connect();
      const response = await client.getObject({ namespaceName, bucketName: options.bucket, objectName: key });
      return response.value as Readable;
    },

    async head(key) {
      assertValidObjectKey(key);
      const { client, namespaceName } = await connect();
      try {
        const response = await client.headObject({ namespaceName, bucketName: options.bucket, objectName: key });
        const sha256 = response.opcMeta?.[SHA_META_KEY] ?? response.opcMeta?.[`opc-meta-${SHA_META_KEY}`] ?? null;
        return { size: response.contentLength, sha256 };
      } catch (error) {
        if (isNotFound(error)) {
          return null;
        }
        throw error;
      }
    },

    async list(prefix) {
      const { client, namespaceName } = await connect();
      const results: ObjectInfo[] = [];
      let start: string | undefined;
      do {
        const response = await client.listObjects({
          namespaceName,
          bucketName: options.bucket,
          prefix,
          fields: "name,size,timeModified",
          ...(start ? { start } : {})
        });
        for (const object of response.listObjects.objects) {
          results.push({
            key: object.name,
            size: object.size ?? 0,
            modifiedAt: object.timeModified ? new Date(object.timeModified).toISOString() : ""
          });
        }
        start = response.listObjects.nextStartWith;
      } while (start);
      return results;
    },

    async delete(key) {
      assertValidObjectKey(key);
      const { client, namespaceName } = await connect();
      try {
        await client.deleteObject({ namespaceName, bucketName: options.bucket, objectName: key });
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    }
  };
}
