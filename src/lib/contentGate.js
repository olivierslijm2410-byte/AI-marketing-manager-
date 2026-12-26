// Pure regels voor de goedkeur-, afwijs- en planningsflow op de Contentkalender. Los van React zodat het testbaar is.

// Bepaalt of een post een planningsvoorstel mag krijgen, en zo nee: waarom.
export function planningGate(post) {
  if (!post) {
    return { ok: false, reden: 'ontbreekt', message: 'Post niet gevonden.' }
  }

  if (!post.caption || !post.image_url) {
    return {
      ok: false,
      reden: 'ontbreekt',
      message: 'Genereer eerst caption en afbeelding. Beide zijn nodig voordat je een planning kunt voorstellen.',
    }
  }

  if (post.caption_afgewezen && post.afbeelding_afgewezen) {
    return {
      ok: false,
      reden: 'afgewezen',
      message: 'Caption en afbeelding zijn afgewezen. Genereer beide opnieuw en keur ze daarna goed.',
    }
  }

  if (post.caption_afgewezen) {
    return {
      ok: false,
      reden: 'afgewezen',
      message: 'De caption is afgewezen. Genereer de caption opnieuw en keur hem daarna goed.',
    }
  }

  if (post.afbeelding_afgewezen) {
    return {
      ok: false,
      reden: 'afgewezen',
      message: 'De afbeelding is afgewezen. Genereer de afbeelding opnieuw en keur haar daarna goed.',
    }
  }

  const allesGoedgekeurd =
    post.caption_goedgekeurd === true &&
    post.afbeelding_goedgekeurd === true &&
    ['goedgekeurd', 'gepland'].includes(post.status)

  if (!allesGoedgekeurd) {
    return {
      ok: false,
      reden: 'niet_goedgekeurd',
      message: 'Keur eerst caption en afbeelding allebei goed voordat je een planning voorstelt.',
    }
  }

  return { ok: true, reden: null, message: '' }
}

// Afwijzen zet alleen de afwijzingsstatus van het onderdeel. Er wordt niets gegenereerd.
export function rejectCaptionPatch(reason) {
  return { caption_goedgekeurd: false, caption_afgewezen: true, rejection_reason: reason }
}

export function rejectImagePatch(reason) {
  return { afbeelding_goedgekeurd: false, afbeelding_afgewezen: true, afbeelding_afwijs_reden: reason }
}

// Na een bewuste nieuwe generatie is het onderdeel weer open voor goedkeuring.
export function regenerateResetPatch(veld) {
  if (veld === 'caption') return { caption_goedgekeurd: false, caption_afgewezen: false }
  // De afwijsreden is verbruikt zodra er opnieuw gegenereerd is.
  return { afbeelding_goedgekeurd: false, afbeelding_afgewezen: false, afbeelding_afwijs_reden: null }
}

// Goedkeuren van een onderdeel haalt eventuele afwijzing weg.
export function approvePatch(veld) {
  const afgewezen = veld === 'caption_goedgekeurd' ? 'caption_afgewezen' : 'afbeelding_afgewezen'
  return { [veld]: true, [afgewezen]: false }
}
