// Pure UI-toestand voor de noodstop op de Advertenties-pagina. Los van React zodat het testbaar is.

// Na het uitschakelen van de noodstop mag geen oude melding of 'gepauzeerd'-stap blijven hangen.
export function killUiAfterDeactivate() {
  return { killStep: 'idle', killError: '', killPausedCount: null }
}

// Melding na een pauzeer-poging. Zonder campagnes niet "0 gepauzeerd" maar een duidelijke zin.
export function killPauseMessage(pausedCount) {
  if (pausedCount === 0) return 'Er zijn geen campagnes om te pauzeren.'
  return `${pausedCount} campagne${pausedCount === 1 ? '' : "'s"} gepauzeerd.`
}
