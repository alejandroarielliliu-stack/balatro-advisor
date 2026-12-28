# Parche versionado de BalatroBot (`v1.5.2-advisor.1`)

Este directorio versiona en Git el overlay mínimo de parches Lua sobre **BalatroBot `v1.5.2`** (upstream sin modificar conservado en `.browser-runtime/balatro-api/mods/balatrobot/`) para que el puente local de pruebas (`mods-1221` y los slots aislados `slots/port-*`) respete las reglas reales de Balatro Steam `1.0.1o-FULL` sin mods.

## Qué corrige

| Archivo | Bug / Motivo | Cambio |
|---|---|---|
| `src/lua/endpoints/buy.lua` | **BUG-02** + Negative en 5/5 | Añade `buy({ card, use: true })` (equivalente real a *Comprar y usar* sin requerir hueco libre en consumibles, validado con `can_use_consumeable()` y `check_use()`); permite comprar comodines y consumibles `NEGATIVE` con ranuras llenas. |
| `src/lua/endpoints/sell.lua` | **BUG-04** | Permite `sell` durante `SMODS_BOOSTER_OPENED` (vender dentro de un sobre abierto, como en Balatro real), rechaza cartas no vendibles (`can_sell_card()`, p. ej. Eternas) y espera la liberación de `G.CONTROLLER.locks.selling_card`. |
| `src/lua/endpoints/pack.lua` | **BUG-04** | Permite recoger comodines `NEGATIVE` de sobres estando 5/5; cierra limpiamente sobres abiertos desde `BLIND_SELECT` (Skip Tags) y cadenas de `Double Tag` hacia un segundo sobre. |
| `src/lua/endpoints/skip.lua` | **BUG-01** & **BUG-04** | Espera al despacho de etiquetas de `G.FUNCS.skip_blind` y a que se liberen los locks de etiqueta / `boss_reroll` antes de devolver `gamestate`, evitando carreras en `Boss Tag`, `Buffoon Tag`, `Charm/Meteor/Ethereal/Standard Tag`, `Top-up Tag` y `Economy Tag`. |
| `src/lua/endpoints/cash_out.lua` | Race previa `ROUND_EVAL` | Conserva en Git el fix local existente: espera al `cash_out_button` del `G.round_eval` actual antes de cobrar. |
| `src/lua/endpoints/play.lua` | Race previa `ROUND_EVAL` | Conserva en Git el fix local existente: ignora `cash_out_button` obsoletos que no pertenecen al `G.round_eval` actual. |
| `src/lua/utils/gamestate.lua` | **BUG-08** | Interpola `#1#` en la descripción de `The Ox` (`bl_ox`) usando `G.GAME.current_round.most_played_poker_hand`, igual que muestra la UI real del juego. |

## Uso

```powershell
# Verificar si mods-1221 y todos los slots están sincronizados con Git:
node tools/balatrobot-patch/apply.mjs --check

# Aplicar / sincronizar a mods-1221 y a todos los slots/port-* existentes:
node tools/balatrobot-patch/apply.mjs --apply

# Tests unitarios del parche:
node --test tools/balatrobot-patch/balatrobot-patch.test.mjs
```

> Nota: al comparar brazos (`dev` vs `ctrl`), ambos deben ejecutarse con el mismo `patchVersion` aplicado para mantener una comparación justa.
