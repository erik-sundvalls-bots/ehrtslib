/**
 * Specialised ADL 1.4 archetypes use the keyword `specialise`. The id must be
 * read on its own and the parent id recorded as parent_archetype_id, so that
 * repositories and OET compilation can find the archetype (#390).
 */

import { assert, assertEquals } from "@std/assert";
import { fromFileUrl } from "@std/path";
import { parseAdl } from "../../../parser/mod.ts";
import {
  ArchetypeRepository,
  compileOetToOperational,
  parseOetXml,
} from "../../../parser/legacy/mod.ts";

const DIR = new URL("../../adl14/specialised_390/", import.meta.url);
const ADL = new URL("openEHR-EHR-CLUSTER.exam-ear.v0.adl", DIR);
const OET = new URL("exam-ear-390.oet", DIR);

const ID = "openEHR-EHR-CLUSTER.exam-ear.v0.0.0";
const PARENT = "openEHR-EHR-CLUSTER.exam.v2.0.0";

Deno.test("ADL 1.4 specialised archetype keeps its own id and parent id (#390)", async () => {
  const src = await Deno.readTextFile(ADL);
  assert(src.includes("\r\n") && src.includes("\nspecialise\r\n"), "fixture keeps CRLF header");
  const r = parseAdl(src);
  assertEquals(r.archetype?.archetype_id?.value, ID);
  assertEquals(r.archetype?.parent_archetype_id?.value, PARENT);
});

Deno.test("ADL 1.4 specialise keyword on the same line as the id (#390)", async () => {
  const src = (await Deno.readTextFile(ADL)).replace(
    /(exam-ear\.v0)\r\nspecialise\r\n\t/,
    "$1 specialise ",
  );
  assert(src.includes("exam-ear.v0 specialise openEHR"), "header rewritten to one line");
  const r = parseAdl(src);
  // Version normalisation only touches ids that stand alone on a line, so the
  // version stays as written here; the id itself must not include the parent.
  assertEquals(r.archetype?.archetype_id?.value, "openEHR-EHR-CLUSTER.exam-ear.v0");
  assertEquals(r.archetype?.parent_archetype_id?.value, "openEHR-EHR-CLUSTER.exam.v2");
});

Deno.test("ADL2 specialize spelling still records the parent id (#390)", async () => {
  const src = (await Deno.readTextFile(ADL)).replace("\nspecialise\r\n", "\nspecialize\r\n");
  const r = parseAdl(src);
  assertEquals(r.archetype?.archetype_id?.value, ID);
  assertEquals(r.archetype?.parent_archetype_id?.value, PARENT);
});

Deno.test("OET rooted on a specialised ADL 1.4 archetype compiles (#390)", async () => {
  const repo = await ArchetypeRepository.fromDirectory(fromFileUrl(DIR));
  assert(repo.has("openEHR-EHR-CLUSTER.exam-ear.v0"), `repository ids: ${repo.listIds().join(", ")}`);
  const oet = parseOetXml(await Deno.readTextFile(OET));
  const { operationalTemplate } = compileOetToOperational(oet, { repository: repo });
  assert(operationalTemplate.definition, "compiled template has a definition");
  assertEquals(operationalTemplate.definition?.rm_type_name, "CLUSTER");
});
