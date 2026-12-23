// Pure UI-toestand voor de noodstop op de Advertenties-pagina. Los van React zodat het testbaar is.

// Na het uitschakelen van de noodstop mag geen oude melding of 'gepauzeerd'-stap blijven hangen.
export function killUiAfterDeactivate() {
  return { killStep: 'idle', killError: '', killPausedCount: null }
}
