import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { definition } from "../shared/definition.ts";
import * as CnbApi from "./CnbApi.ts";
import * as CnbCredentials from "./CnbCredentials.ts";
import * as CnbIssueTracker from "./CnbIssueTracker.ts";
import * as CnbPullRequestProvider from "./CnbPullRequestProvider.ts";
import * as CnbSourceControlProvider from "./CnbSourceControlProvider.ts";

const services = CnbApi.layer.pipe(Layer.provideMerge(CnbCredentials.layer));

const makeInstance = Effect.all({
  sourceControl: CnbSourceControlProvider.make,
  discovery: CnbSourceControlProvider.makeDiscovery,
  pullRequests: CnbPullRequestProvider.make,
  issues: CnbIssueTracker.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, services),
});
