// Regressietests voor de Fase 5 UX-punten: planning-gate, afwijzen zonder generatie, noodstop-melding.
// Draaien: node --test scripts/test-fase5-ux.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  approvePatch,
  planningGate,
  regenerateResetPatch,
  rejectCaptionPatch,
  rejectImagePatch,
} from "../src/lib/contentGate.js"
import { killPauseMessage } from "../src/lib/killswitchUi.js"

const klaar = {
  caption: "Tekst",
  image_url: "https://example.test/a.png",
  caption_goedgekeurd: true,
  afbeelding_goedgekeurd: true,
  caption_afgewezen: false,
  afbeelding_afgewezen: false,
  status: "goedgekeurd",
}

test("planning: geen caption of afbeelding -> beide eerst genereren", () => {
  const zonderCaption = planningGate({ ...klaar, caption: null })
  assert.equal(zonderCaption.ok, false)
  assert.equal(zonderCaption.reden, "ontbreekt")
  assert.match(zonderCaption.message, /Genereer eerst caption en afbeelding/)

  const zonderAfbeelding = planningGate({ ...klaar, image_url: null })
  assert.equal(zonderAfbeelding.reden, "ontbreekt")
})

test("planning: beide aanwezig maar niet allebei goedgekeurd -> eerst goedkeuren", () => {
  const captionNog = planningGate({ ...klaar, caption_goedgekeurd: false, status: "wacht_op_goedkeuring" })
  assert.equal(captionNog.ok, false)
  assert.equal(captionNog.reden, "niet_goedgekeurd")

  const beideNog = planningGate({
    ...klaar,
    caption_goedgekeurd: false,
    afbeelding_goedgekeurd: false,
    status: "wacht_op_goedkeuring",
  })
  assert.equal(beideNog.reden, "niet_goedgekeurd")
})

test("planning: afgewezen onderdeel -> eerst opnieuw genereren en daarna goedkeuren", () => {
  const caption = planningGate({ ...klaar, caption_goedgekeurd: false, caption_afgewezen: true, status: "wacht_op_goedkeuring" })
  assert.equal(caption.reden, "afgewezen")
  assert.match(caption.message, /caption is afgewezen/)

  const afbeelding = planningGate({ ...klaar, afbeelding_goedgekeurd: false, afbeelding_afgewezen: true, status: "wacht_op_goedkeuring" })
  assert.equal(afbeelding.reden, "afgewezen")
  assert.match(afbeelding.message, /afbeelding is afgewezen/)

  const beide = planningGate({
    ...klaar,
    caption_goedgekeurd: false,
    afbeelding_goedgekeurd: false,
    caption_afgewezen: true,
    afbeelding_afgewezen: true,
    status: "wacht_op_goedkeuring",
  })
  assert.match(beide.message, /Caption en afbeelding zijn afgewezen/)
})

test("planning: alleen bij aanwezig en goedgekeurd mag een voorstel komen", () => {
  assert.deepEqual(planningGate(klaar), { ok: true, reden: null, message: "" })
  assert.equal(planningGate({ ...klaar, status: "gepland" }).ok, true)
  // Flags wel goed, maar status nog niet goedgekeurd: niet toegestaan.
  assert.equal(planningGate({ ...klaar, status: "wacht_op_goedkeuring" }).ok, false)
})

test("afwijzen zet alleen de afwijzingsvlag en genereert niets", () => {
  const caption = rejectCaptionPatch("te formeel")
  assert.deepEqual(caption, { caption_goedgekeurd: false, caption_afgewezen: true, rejection_reason: "te formeel" })
  // Geen veld dat een generatie of een nieuwe caption/afbeelding-URL aanraakt.
  assert.equal("caption" in caption, false)
  assert.equal("image_url" in caption, false)

  const afbeelding = rejectImagePatch("kleuren te fel")
  assert.deepEqual(afbeelding, {
    afbeelding_goedgekeurd: false,
    afbeelding_afgewezen: true,
    afbeelding_afwijs_reden: "kleuren te fel",
  })
  assert.equal("image_url" in afbeelding, false)
  assert.equal("image_status" in afbeelding, false)
})

test("goedkeuren en opnieuw genereren wissen de afwijzing van dat onderdeel", () => {
  assert.deepEqual(approvePatch("caption_goedgekeurd"), { caption_goedgekeurd: true, caption_afgewezen: false })
  assert.deepEqual(approvePatch("afbeelding_goedgekeurd"), { afbeelding_goedgekeurd: true, afbeelding_afgewezen: false })
  assert.deepEqual(regenerateResetPatch("caption"), { caption_goedgekeurd: false, caption_afgewezen: false })
  assert.deepEqual(regenerateResetPatch("afbeelding"), {
    afbeelding_goedgekeurd: false,
    afbeelding_afgewezen: false,
    afbeelding_afwijs_reden: null,
  })
})

test("noodstop: zonder campagnes een duidelijke melding, niet '0 gepauzeerd'", () => {
  assert.equal(killPauseMessage(0), "Er zijn geen campagnes om te pauzeren.")
  assert.equal(killPauseMessage(1), "1 campagne gepauzeerd.")
  assert.equal(killPauseMessage(3), "3 campagne's gepauzeerd.")
})

test("Contentkalender: de afwijs-handlers roepen geen generatie aan", () => {
  const bron = readFileSync(new URL("../src/pages/dashboard/Contentkalender.jsx", import.meta.url), "utf8")

  for (const naam of ["handleSubmitRejection", "handleRejectImage"]) {
    const start = bron.indexOf(`async function ${naam}(`)
    assert.notEqual(start, -1, `${naam} niet gevonden`)
    const eind = bron.indexOf("\n  }\n", start)
    const body = bron.slice(start, eind)
    assert.doesNotMatch(body, /callGenerate|handleGenerate|generate-/, `${naam} genereert nieuwe content`)
  }

  // Het afbeelding-afwijsformulier moet handleRejectImage aanroepen met de reden, niet de generator.
  assert.match(bron, /if \(reason\) handleRejectImage\(post\.id, reason\)/)
  assert.doesNotMatch(bron, /Afwijzen[\s\S]{0,120}handleGenerateImage/)
})

test("Contentkalender: planning wordt niet meer automatisch opgehaald", () => {
  const bron = readFileSync(new URL("../src/pages/dashboard/Contentkalender.jsx", import.meta.url), "utf8")
  const approveStart = bron.indexOf("async function handleApproveOnderdeel(")
  const approveEind = bron.indexOf("\n  async function handleSubmitRejection", approveStart)
  assert.doesNotMatch(bron.slice(approveStart, approveEind), /fetchScheduleSuggestion/)
  assert.match(bron, /onClick=\{\(\) => handleProposeSchedule\(post\)\}/)
})
