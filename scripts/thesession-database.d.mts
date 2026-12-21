// Types of thesession-database.mjs, for the tests that build a database.json
// the way the deploy does (src/services/theSessionDatabase.test.ts). The shape
// itself is the device's (src/services/theSessionDatabase.ts).
import type { TheSessionDatabase } from '../src/services/theSessionDatabase';

export declare function buildDatabase(tunesJson: unknown, aliasesJson: unknown, settingPopularityJson: unknown, tunePopularityJson: unknown): TheSessionDatabase;
