import { artifactIdSchema, contentIdSchema } from "@foundry/artifacts";
import { z } from "zod";

import {
  installationIdSchema,
  moduleIdSchema,
  runtimeInstanceIdSchema,
} from "./domain";
import { moduleManifestSchema } from "./manifest";

export const moduleSchema = z
  .object({
    artifactId: artifactIdSchema,
    id: moduleIdSchema,
  })
  .readonly();
export type Module = z.infer<typeof moduleSchema>;

export const storedManifestSchema = z
  .object({
    contentId: contentIdSchema,
    manifest: moduleManifestSchema,
    moduleId: moduleIdSchema,
  })
  .readonly();
export type StoredManifest = z.infer<typeof storedManifestSchema>;

export const retainedManifestSchema = storedManifestSchema
  .unwrap()
  .omit({ moduleId: true })
  .readonly();
export type RetainedManifest = z.infer<typeof retainedManifestSchema>;

const installationFields = {
  containerId: z.string().min(1).nullable(),
  contentId: contentIdSchema,
  createdAt: z.int(),
  generation: z.number().int().nonnegative(),
  id: installationIdSchema,
  moduleId: moduleIdSchema,
  startAttempts: z.number().int().nonnegative(),
  updatedAt: z.int(),
};

const holderSchema = z.string().min(1);
const leaseExpirySchema = z.int().nullable();

export const installationSchema = z
  .discriminatedUnion("status", [
    z.object({
      ...installationFields,
      enabled: z.boolean(),
      holder: z.null(),
      leaseExpiresAt: z.null(),
      runtimeInstanceId: z.null(),
      status: z.literal("idle"),
    }),
    z.object({
      ...installationFields,
      enabled: z.literal(true),
      holder: holderSchema,
      leaseExpiresAt: leaseExpirySchema,
      runtimeInstanceId: z.null(),
      status: z.literal("starting"),
    }),
    z.object({
      ...installationFields,
      enabled: z.literal(true),
      holder: holderSchema,
      leaseExpiresAt: leaseExpirySchema,
      runtimeInstanceId: runtimeInstanceIdSchema,
      status: z.literal("active"),
    }),
    z.object({
      ...installationFields,
      enabled: z.literal(true),
      holder: z.null(),
      leaseExpiresAt: z.null(),
      runtimeInstanceId: runtimeInstanceIdSchema,
      status: z.literal("detached"),
    }),
    z.object({
      ...installationFields,
      enabled: z.boolean(),
      holder: holderSchema,
      leaseExpiresAt: leaseExpirySchema,
      runtimeInstanceId: runtimeInstanceIdSchema.nullable(),
      status: z.literal("stopping"),
    }),
    z.object({
      ...installationFields,
      enabled: z.literal(true),
      holder: z.null(),
      leaseExpiresAt: z.null(),
      runtimeInstanceId: z.null(),
      status: z.literal("failed"),
    }),
  ])
  .readonly();
export type Installation = z.infer<typeof installationSchema>;
export interface InstallationFields {
  readonly containerId: string | null;
  readonly contentId: Installation["contentId"];
  readonly createdAt: number;
  readonly enabled: boolean;
  readonly generation: number;
  readonly holder: string | null;
  readonly id: Installation["id"];
  readonly leaseExpiresAt: number | null;
  readonly moduleId: Installation["moduleId"];
  readonly runtimeInstanceId: Installation["runtimeInstanceId"];
  readonly startAttempts: number;
  readonly status: Installation["status"];
  readonly updatedAt: number;
}
export type InstallationIn<Status extends Installation["status"]> = Extract<
  Installation,
  { readonly status: Status }
>;

export const installationGrantSchema = z
  .object({
    capability: z.string().min(1),
    constraintsDigest: z.string().min(1),
    createdAt: z.int(),
    version: z.number().int().positive(),
  })
  .readonly();
export type InstallationGrant = z.infer<typeof installationGrantSchema>;

export const storedInstallationSchema = z
  .object({
    installation: installationSchema,
  })
  .readonly();
export type StoredInstallation = z.infer<typeof storedInstallationSchema>;
