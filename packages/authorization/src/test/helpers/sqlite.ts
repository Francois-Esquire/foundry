import {
  authorizationClaims,
  authorizationGrants,
  authorizationRestrictions,
} from "@foundry/authorization/store/tables";
import {
  type DatabaseLocation,
  type LibsqlDatabases,
  libsqlDatabases as openLibsqlDatabases,
} from "@foundry/lib/testing";

export type {
  DatabaseLocation,
  LibsqlDatabases,
} from "@foundry/lib/testing";

export function libsqlDatabases(location: DatabaseLocation): LibsqlDatabases {
  return openLibsqlDatabases(location, {
    name: "authorization",
    tables: [
      authorizationGrants,
      authorizationRestrictions,
      authorizationClaims,
    ],
  });
}
