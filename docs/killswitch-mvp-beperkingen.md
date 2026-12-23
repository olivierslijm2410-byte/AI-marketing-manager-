# Killswitch (Fase 5): geaccepteerde MVP-beperkingen

Deze beperkingen zijn na de Codex-reviews bewust geaccepteerd voor de MVP. Ze worden niet opgelost zonder nieuw besluit.

1. **Handmatige activatie in Meta Ads Manager** kan de lokale killswitch niet blokkeren. Zo'n campagne wordt pas gecorrigeerd bij de volgende noodstop.
2. **Een crash tussen claim en Meta-ID** laat een creatie als onopgelost staan. De noodstop geeft dan geen volledig succes tot iemand die handmatig controleert.
3. **Campagnes die niet kunnen worden teruggedraaid** (registratie én verwijdering bij Meta mislukken) krijgen de status `handmatige_controle_nodig`. Die blijven de noodstop onvolledig maken tot ze zijn gecontroleerd.
4. **Geen wachtrij-systeem.** Retry-volgorde wordt bijgehouden met `laatste_poging_at` in het register. Campagnes die nog geen poging kregen, gaan voor.
5. **Het tijdbudget van 90 s** en het Meta-gedrag zijn niet verifieerd tegen productie. Er zijn geen live Meta-aanroepen gedaan.
6. **Campagnes van vóór het eigendomsregister** worden via de backfill in de migratie geregistreerd. Campagnes die daarbuiten vallen, zijn niet te vinden.
