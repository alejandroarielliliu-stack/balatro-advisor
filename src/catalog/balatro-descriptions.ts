/** Native Balatro 1.0.1o-FULL localization templates (es_419.lua) with formatting markers.
 * Extracted statically from owned Balatro.exe without executing Lua.
 * Rendered by src/ui/balatro-text.ts using authentic G.C palette rules.
 */
export interface BalatroDescriptionTemplate {
  readonly template: readonly string[];
  readonly vars?: readonly (string | number)[];
  readonly varColors?: readonly string[];
}

export const BALATRO_DESCRIPTIONS: Readonly<Record<string, BalatroDescriptionTemplate>> = {
  "v_antimatter": {
    "template": [
      "{C:dark_edition}+1{} ranura de comodín"
    ],
    "vars": [
      15
    ]
  },
  "v_blank": {
    "template": [
      "{C:inactive}¿No hace nada?"
    ],
    "vars": [
      5
    ]
  },
  "v_clearance_sale": {
    "template": [
      "Todas las cartas y paquetes",
      "en la tienda a {C:attention}#1# %{} menos"
    ],
    "vars": [
      25
    ]
  },
  "v_crystal_ball": {
    "template": [
      "{C:attention}+1{} ranura de consumible"
    ],
    "vars": [
      3
    ]
  },
  "v_directors_cut": {
    "template": [
      "Renueva la ciega jefe",
      "{C:attention}1{} vez por apuesta inicial,",
      "{C:money}#1# ${} por cambio"
    ],
    "vars": [
      10
    ]
  },
  "v_glow_up": {
    "template": [
      "Las cartas {C:dark_edition}laminadas{}, {C:dark_edition}holográficas{} y",
      "{C:dark_edition}polícromas{}",
      "aparecen {C:attention}#1#X{} más veces"
    ],
    "vars": [
      4
    ]
  },
  "v_grabber": {
    "template": [
      "Gana para siempre",
      "{C:blue}+#1#{} mano(s)",
      "por ronda"
    ],
    "vars": [
      1
    ]
  },
  "v_hieroglyph": {
    "template": [
      "{C:attention}-#1#{} apuesta inicial,",
      "{C:blue}-#1#{} mano",
      "cada ronda"
    ],
    "vars": [
      1
    ]
  },
  "v_hone": {
    "template": [
      "Las cartas {C:dark_edition}laminadas{}, {C:dark_edition}holográficas{} y",
      "{C:dark_edition}polícromas{}",
      "aparecen {C:attention}#1#X{} más veces"
    ],
    "vars": [
      2
    ]
  },
  "v_illusion": {
    "template": [
      "Las {C:attention}cartas de juego{} en la tienda",
      "pueden tener una {C:enhanced}mejora{},",
      "{C:dark_edition}edición{} y/o un {C:attention}sello{}"
    ],
    "vars": [
      4
    ]
  },
  "v_liquidation": {
    "template": [
      "Todas las cartas y paquetes",
      "en la tienda a {C:attention}#1# %{} menos"
    ],
    "vars": [
      50
    ]
  },
  "v_magic_trick": {
    "template": [
      "Las {C:attention}cartas de juego{} pueden",
      "comprarse",
      "en la {C:attention}tienda"
    ],
    "vars": [
      4
    ]
  },
  "v_money_tree": {
    "template": [
      "Aumenta el tope de",
      "interés ganado en",
      "cada ronda a {C:money}$#1#{}"
    ],
    "vars": [
      20
    ]
  },
  "v_nacho_tong": {
    "template": [
      "Gana para siempre",
      "{C:blue}+#1#{} mano(s)",
      "por ronda"
    ],
    "vars": [
      1
    ]
  },
  "v_observatory": {
    "template": [
      "Las cartas de {C:planet}planeta{} en",
      "el área de {C:attention}consumibles{} otorgan",
      "{X:red,C:white} X#1# {} multi para su",
      "{C:attention}mano de póker específica"
    ],
    "vars": [
      1.5
    ]
  },
  "v_omen_globe": {
    "template": [
      "Las cartas {C:spectral}espectrales{} pueden",
      "aparecer en cualquier",
      "{C:attention}paquete arcano"
    ],
    "vars": [
      4
    ]
  },
  "v_overstock_norm": {
    "template": [
      "{C:attention}+1{} ranura de carta",
      "disponible en la tienda"
    ]
  },
  "v_overstock_plus": {
    "template": [
      "{C:attention}+1{} ranura de carta",
      "disponible en la tienda"
    ]
  },
  "v_paint_brush": {
    "template": [
      "{C:attention}+#1#{} tamaño de mano"
    ],
    "vars": [
      1
    ]
  },
  "v_palette": {
    "template": [
      "{C:attention}+#1#{} tamaño de mano"
    ],
    "vars": [
      1
    ]
  },
  "v_petroglyph": {
    "template": [
      "{C:attention}-#1#{} apuesta inicial,",
      "{C:red}-#1#{} descarte",
      "cada ronda"
    ],
    "vars": [
      1
    ]
  },
  "v_planet_merchant": {
    "template": [
      "Las cartas de {C:planet}planeta{} aparecen",
      "{C:attention}#1# X{} veces más seguido",
      "en la tienda"
    ],
    "vars": [
      2
    ]
  },
  "v_planet_tycoon": {
    "template": [
      "Las cartas de {C:planet}planeta{} aparecen",
      "{C:attention}#1# X{} veces más seguido",
      "en la tienda"
    ],
    "vars": [
      4
    ]
  },
  "v_recyclomancy": {
    "template": [
      "Gana",
      "para siempre {C:red}+#1#{} descarte",
      "cada ronda"
    ],
    "vars": [
      1
    ]
  },
  "v_reroll_glut": {
    "template": [
      "Las renovaciones cuestan",
      "{C:money}#1# ${} menos"
    ],
    "vars": [
      2
    ]
  },
  "v_reroll_surplus": {
    "template": [
      "Las renovaciones cuestan",
      "{C:money}#1# ${} menos"
    ],
    "vars": [
      2
    ]
  },
  "v_retcon": {
    "template": [
      "Renueva la ciega jefe",
      "{C:attention}ilimitadas{} veces,",
      "{C:money}#1# ${} por cambio"
    ],
    "vars": [
      10
    ]
  },
  "v_seed_money": {
    "template": [
      "Aumenta el tope de",
      "interés ganado en",
      "cada ronda a {C:money}$#1#{}"
    ],
    "vars": [
      10
    ]
  },
  "v_tarot_merchant": {
    "template": [
      "Las cartas de {C:tarot}tarot{} aparecen",
      "{C:attention}#1# X{} veces más seguido",
      "en la tienda"
    ],
    "vars": [
      2
    ]
  },
  "v_tarot_tycoon": {
    "template": [
      "Las cartas de {C:tarot}tarot{} aparecen",
      "{C:attention}#1# X{} veces más seguido",
      "en la tienda"
    ],
    "vars": [
      4
    ]
  },
  "v_telescope": {
    "template": [
      "Los {C:attention}paquetes celestiales{} siempre",
      "contienen la carta de {C:planet}planeta{}",
      "para tu {C:attention}mano de póker",
      "más jugada"
    ],
    "vars": [
      3
    ]
  },
  "v_wasteful": {
    "template": [
      "Gana",
      "para siempre {C:red}+#1#{} descarte",
      "cada ronda"
    ],
    "vars": [
      1
    ]
  },
  "c_chariot": {
    "template": [
      "Mejora {C:attention}#1#{} carta",
      "seleccionada a",
      "{C:attention}#2#"
    ],
    "vars": [
      1,
      "Carta de acero"
    ]
  },
  "c_death": {
    "template": [
      "Selecciona {C:attention}#1#{} cartas,",
      "convierte la carta {C:attention}izquierda{}",
      "en la carta {C:attention}derecha{}",
      "{C:inactive}(Arrastra para acomodar)"
    ],
    "vars": [
      2
    ]
  },
  "c_devil": {
    "template": [
      "Mejora {C:attention}#1#{} carta",
      "seleccionada a",
      "{C:attention}#2#"
    ],
    "vars": [
      1,
      "Carta de oro"
    ]
  },
  "c_emperor": {
    "template": [
      "Genera hasta {C:attention}#1#",
      "cartas de {C:tarot}tarot{} al azar",
      "{C:inactive}(Debe haber espacio)"
    ],
    "vars": [
      2
    ]
  },
  "c_empress": {
    "template": [
      "Mejora {C:attention}#1# cartas",
      "seleccionadas a",
      "{C:attention}#2#s"
    ],
    "vars": [
      2,
      "Carta multi"
    ]
  },
  "c_fool": {
    "template": [
      "Genera la última",
      "carta de {C:tarot}tarot{} o de {C:planet}planeta{}",
      "usada en esta partida",
      "a excepción de {s:0.8,C:tarot}El loco{s:0.8}"
    ],
    "vars": [
      "Ninguna"
    ]
  },
  "c_hanged_man": {
    "template": [
      "Destruye hasta",
      "{C:attention}#1#{} cartas seleccionadas"
    ],
    "vars": [
      2
    ]
  },
  "c_heirophant": {
    "template": [
      "Mejora {C:attention}#1# cartas",
      "seleccionadas a",
      "{C:attention}#2#"
    ],
    "vars": [
      2,
      "Carta adicional"
    ]
  },
  "c_hermit": {
    "template": [
      "Duplica el dinero",
      "{C:inactive}(Máx. de {C:money}#1# ${C:inactive})"
    ],
    "vars": [
      20,
      0
    ]
  },
  "c_high_priestess": {
    "template": [
      "Genera hasta {C:attention}#1#",
      "cartas de {C:planet}planeta{} al azar",
      "{C:inactive}(Debe haber espacio)"
    ],
    "vars": [
      2
    ]
  },
  "c_judgement": {
    "template": [
      "Genera una carta",
      "de {C:attention}comodín{} al azar",
      "{C:inactive}(Debe haber espacio)"
    ]
  },
  "c_justice": {
    "template": [
      "Mejora {C:attention}#1#{} carta",
      "seleccionada a",
      "{C:attention}#2#"
    ],
    "vars": [
      1,
      "Carta de vidrio"
    ]
  },
  "c_lovers": {
    "template": [
      "Mejora {C:attention}#1#{} carta",
      "seleccionada a",
      "{C:attention}#2#"
    ],
    "vars": [
      1,
      "Carta versátil"
    ]
  },
  "c_magician": {
    "template": [
      "Mejora {C:attention}#1#{}",
      "carta(s) seleccionada(s) a",
      "{C:attention}#2#"
    ],
    "vars": [
      2,
      "Carta de la suerte"
    ]
  },
  "c_moon": {
    "template": [
      "Convierte hasta",
      "{C:attention}#1#{} cartas seleccionadas",
      "en {V:1}#2#{}"
    ],
    "vars": [
      3,
      "Tréboles"
    ],
    "varColors": [
      "clubs"
    ]
  },
  "c_star": {
    "template": [
      "Convierte hasta",
      "{C:attention}#1#{} cartas seleccionadas",
      "en {V:1}#2#{}"
    ],
    "vars": [
      3,
      "Diamantes"
    ],
    "varColors": [
      "diamonds"
    ]
  },
  "c_strength": {
    "template": [
      "Aumenta la categoría de",
      "hasta {C:attention}#1#{} cartas",
      "elegidas en {C:attention}1"
    ],
    "vars": [
      2
    ]
  },
  "c_sun": {
    "template": [
      "Convierte hasta",
      "{C:attention}#1#{} cartas seleccionadas",
      "en {V:1}#2#{}"
    ],
    "vars": [
      3,
      "Corazones"
    ],
    "varColors": [
      "hearts"
    ]
  },
  "c_temperance": {
    "template": [
      "Otorga el valor total de venta",
      "de todos los comodines",
      "actuales {C:inactive}(Máx. de {C:money}#1# ${C:inactive})",
      "{C:inactive}(Actual {C:money}#2# ${C:inactive})"
    ],
    "vars": [
      50,
      0
    ]
  },
  "c_tower": {
    "template": [
      "Mejora {C:attention}#1#{} carta",
      "seleccionada a",
      "{C:attention}#2#"
    ],
    "vars": [
      1,
      "Carta de piedra"
    ]
  },
  "c_wheel_of_fortune": {
    "template": [
      "{C:green}#1# en #2#{} probabilidades de agregar",
      "que sean {C:dark_edition}laminadas{}, {C:dark_edition}holográficas{} o",
      "{C:dark_edition}polícromas{}",
      "a un {C:attention}comodín al azar"
    ],
    "vars": [
      1,
      4
    ]
  },
  "c_world": {
    "template": [
      "Convierte hasta",
      "{C:attention}#1#{} cartas seleccionadas",
      "en {V:1}#2#{}"
    ],
    "vars": [
      3,
      "Espadas"
    ],
    "varColors": [
      "spades"
    ]
  },
  "c_ceres": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Full de color",
      4,
      40
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_earth": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Full",
      2,
      25
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_eris": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Cinco de color",
      3,
      50
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_jupiter": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Color",
      2,
      15
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_mars": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Póker",
      3,
      30
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_mercury": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Pareja",
      1,
      15
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_neptune": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Escalera de color",
      4,
      40
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_planet_x": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Cinco iguales",
      3,
      35
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_pluto": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Carta alta",
      1,
      10
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_saturn": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Escalera",
      3,
      30
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_uranus": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Doble pareja",
      1,
      20
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_venus": {
    "template": [
      "{S:0.8}({S:0.8,V:1}nvl. #1#{S:0.8}){} Aumento de nivel",
      "{C:attention}#2#",
      "{C:mult}+#3#{} multi y",
      "{C:chips}+#4#{} fichas"
    ],
    "vars": [
      1,
      "Trío",
      2,
      20
    ],
    "varColors": [
      "chips"
    ]
  },
  "c_ankh": {
    "template": [
      "Crea una copia de un",
      "{C:attention}comodín{} aleatorio,",
      "destruye los demás"
    ]
  },
  "c_aura": {
    "template": [
      "Agrega efectos de {C:dark_edition}laminado{}, {C:dark_edition}holográfico{}",
      "o {C:dark_edition}polícromo{} a",
      "{C:attention}1{} carta seleccionada de tu mano"
    ]
  },
  "c_black_hole": {
    "template": [
      "Aumenta todas",
      "las {C:legendary,E:1}manos de póker",
      "{C:attention}1{} nivel"
    ]
  },
  "c_cryptid": {
    "template": [
      "Crea {C:attention}#1#{} copias de",
      "{C:attention}1{} carta seleccionada",
      "en tu mano"
    ],
    "vars": [
      2
    ]
  },
  "c_deja_vu": {
    "template": [
      "Agrega un {C:red}sello rojo{}",
      "a {C:attention}1{} carta seleccionada",
      "de tu mano al azar"
    ],
    "vars": [
      1
    ]
  },
  "c_ectoplasm": {
    "template": [
      "Agrega {C:dark_edition}negativo{}",
      "a un {C:attention}comodín al azar",
      "{C:red}-1{} de tamaño de mano"
    ],
    "vars": [
      1
    ]
  },
  "c_familiar": {
    "template": [
      "Destruye {C:attention}1{} carta",
      "de tu mano al azar,",
      "agrega {C:attention}#1#{} {C:attention}cartas {C:attention}de figura{} mejoradas",
      "al azar a tu mano"
    ],
    "vars": [
      3
    ]
  },
  "c_grim": {
    "template": [
      "Destruye {C:attention}1{} carta",
      "de tu mano al azar,",
      "agrega {C:attention}#1#{} {C:attention}ases{} {C:attention}mejorados{}",
      "a tu mano al azar"
    ],
    "vars": [
      2
    ]
  },
  "c_hex": {
    "template": [
      "Agrega {C:dark_edition}policromía{} a un",
      "{C:attention}comodín{} aleatorio,",
      "destruye los demás"
    ]
  },
  "c_immolate": {
    "template": [
      "Destruye {C:attention}#1#{} cartas",
      "de tu mano al azar,",
      "gana {C:money}#2# $"
    ],
    "vars": [
      5,
      20
    ]
  },
  "c_incantation": {
    "template": [
      "Destruye {C:attention}1{} carta",
      "de tu mano al azar, agrega {C:attention}#1#",
      "carta {C:attention}mejorada numerada",
      "a tu mano al azar"
    ],
    "vars": [
      4
    ]
  },
  "c_medium": {
    "template": [
      "Agrega un {C:purple}sello morado{}",
      "a {C:attention}1{} carta seleccionada",
      "de tu mano al azar"
    ],
    "vars": [
      1
    ]
  },
  "c_ouija": {
    "template": [
      "Convierte todas las cartas",
      "de tu mano en una sola",
      "{C:attention}categoría al azar",
      "{C:red}-1{} de tamaño de mano"
    ]
  },
  "c_sigil": {
    "template": [
      "Convierte todas las cartas",
      "de tu mano en un solo",
      "{C:attention}palo al azar"
    ]
  },
  "c_soul": {
    "template": [
      "Crea un",
      "comodín {C:legendary,E:1}legendario{}",
      "{C:inactive}(Debe haber espacio)"
    ]
  },
  "c_talisman": {
    "template": [
      "Agrega un {C:attention}sello de oro{}",
      "a {C:attention}1{} carta seleccionada",
      "de tu mano al azar"
    ],
    "vars": [
      1
    ]
  },
  "c_trance": {
    "template": [
      "Agrega un {C:blue}sello azul{}",
      "a {C:attention}1{} carta seleccionada",
      "de tu mano al azar"
    ],
    "vars": [
      1
    ]
  },
  "c_wraith": {
    "template": [
      "Genera una carta",
      "de {C:attention}comodín{} {C:red}rara{} al azar,",
      "deja el dinero en {C:money}0 $"
    ]
  },
  "p_arcana_normal_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{} para",
      "usar de inmediato"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_arcana_normal_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{} para",
      "usar de inmediato"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_arcana_normal_3": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{} para",
      "usar de inmediato"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_arcana_normal_4": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{} para",
      "usar de inmediato"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_arcana_jumbo_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      5
    ]
  },
  "p_arcana_jumbo_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      5
    ]
  },
  "p_arcana_mega_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{}",
      "para usar de inmediato"
    ],
    "vars": [
      2,
      5
    ]
  },
  "p_arcana_mega_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{}",
      "para usar de inmediato"
    ],
    "vars": [
      2,
      5
    ]
  },
  "p_celestial_normal_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_celestial_normal_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_celestial_normal_3": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_celestial_normal_4": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_celestial_jumbo_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      5
    ]
  },
  "p_celestial_jumbo_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      5
    ]
  },
  "p_celestial_mega_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      2,
      5
    ]
  },
  "p_celestial_mega_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      2,
      5
    ]
  },
  "p_spectral_normal_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:spectral}espectrales{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      2
    ]
  },
  "p_spectral_normal_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:spectral}espectrales{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      2
    ]
  },
  "p_spectral_jumbo_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:spectral}espectrales{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      4
    ]
  },
  "p_spectral_mega_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:spectral}espectrales{}",
      "para usar de inmediato"
    ],
    "vars": [
      2,
      4
    ]
  },
  "p_standard_normal_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_standard_normal_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_standard_normal_3": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_standard_normal_4": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      1,
      3
    ]
  },
  "p_standard_jumbo_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      1,
      5
    ]
  },
  "p_standard_jumbo_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      1,
      5
    ]
  },
  "p_standard_mega_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      2,
      5
    ]
  },
  "p_standard_mega_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      2,
      5
    ]
  },
  "p_buffoon_normal_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:joker}comodín{}"
    ],
    "vars": [
      1,
      2
    ]
  },
  "p_buffoon_normal_2": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:joker}comodín{}"
    ],
    "vars": [
      1,
      2
    ]
  },
  "p_buffoon_jumbo_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:joker}comodín{}"
    ],
    "vars": [
      1,
      4
    ]
  },
  "p_buffoon_mega_1": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:joker}comodín{}"
    ],
    "vars": [
      2,
      4
    ]
  },
  "arcana-jumbo": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      5
    ]
  },
  "arcana-mega": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{}",
      "para usar de inmediato"
    ],
    "vars": [
      2,
      5
    ]
  },
  "arcana-normal": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:tarot}tarot{} para",
      "usar de inmediato"
    ],
    "vars": [
      1,
      3
    ]
  },
  "buffoon-jumbo": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:joker}comodín{}"
    ],
    "vars": [
      1,
      4
    ]
  },
  "buffoon-mega": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:joker}comodín{}"
    ],
    "vars": [
      2,
      4
    ]
  },
  "buffoon-normal": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:joker}comodín{}"
    ],
    "vars": [
      1,
      2
    ]
  },
  "celestial-jumbo": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      5
    ]
  },
  "celestial-mega": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      2,
      5
    ]
  },
  "celestial-normal": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas de {C:planet}planeta{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      3
    ]
  },
  "spectral-jumbo": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:spectral}espectrales{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      4
    ]
  },
  "spectral-mega": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:spectral}espectrales{}",
      "para usar de inmediato"
    ],
    "vars": [
      2,
      4
    ]
  },
  "spectral-normal": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:spectral}espectrales{}",
      "para usar de inmediato"
    ],
    "vars": [
      1,
      2
    ]
  },
  "standard-jumbo": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      1,
      5
    ]
  },
  "standard-mega": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      2,
      5
    ]
  },
  "standard-normal": {
    "template": [
      "Elige {C:attention}#1#{} de hasta",
      "{C:attention}#2# cartas {C:attention}de juego{}",
      "para agregar a tu baraja"
    ],
    "vars": [
      1,
      3
    ]
  },
  "tag_boss": {
    "template": [
      "Renueva",
      "la {C:attention}ciega jefe"
    ]
  },
  "tag_buffoon": {
    "template": [
      "Otorga gratis un",
      "{C:attention}paquete de bufón"
    ]
  },
  "tag_charm": {
    "template": [
      "Otorga gratis un",
      "{C:tarot}paquete arcano mega"
    ]
  },
  "tag_coupon": {
    "template": [
      "Las cartas iniciales",
      "y los paquetes potenciadores",
      "en la próxima tienda son gratis"
    ]
  },
  "tag_d_six": {
    "template": [
      "Las renovaciones en la tienda siguiente",
      "comienzan en {C:money}0 $"
    ]
  },
  "tag_double": {
    "template": [
      "Otorga una copia de",
      "la {C:attention}etiqueta{} siguiente seleccionada",
      "{s:0.8}a excepción de {s:0.8,C:attention}Etiqueta doble"
    ]
  },
  "tag_economy": {
    "template": [
      "Duplica el dinero",
      "{C:inactive}(Máx. de {C:money}#1# ${C:inactive})"
    ],
    "vars": [
      40
    ]
  },
  "tag_ethereal": {
    "template": [
      "Otorga gratis",
      "un {C:planet}paquete espectral"
    ]
  },
  "tag_foil": {
    "template": [
      "El próximo comodín de la",
      "tienda de la edición base es gratis y",
      "se vuelve {C:dark_edition}laminado"
    ]
  },
  "tag_garbage": {
    "template": [
      "Otorga {C:money}#1# ${} por cada",
      "{C:red}descarte{} sin usar en esta partida",
      "{C:inactive}(Otorgará {C:money}#2# ${C:inactive})"
    ],
    "vars": [
      1,
      0
    ]
  },
  "tag_handy": {
    "template": [
      "Otorga {C:money}#1# ${} por cada",
      "{C:blue}mano{} jugada en esta partida",
      "{C:inactive}(Otorgará {C:money}#2# ${C:inactive})"
    ],
    "vars": [
      1,
      0
    ]
  },
  "tag_holo": {
    "template": [
      "El próximo comodín de la",
      "tienda de la edición base es gratis y",
      "se vuelve {C:dark_edition}holográfico"
    ]
  },
  "tag_investment": {
    "template": [
      "Después de derrotar",
      "a la ciega jefe,",
      "gana {C:money}#1# $"
    ],
    "vars": [
      25
    ]
  },
  "tag_juggle": {
    "template": [
      "{C:attention}+#1#{} tamaño de mano",
      "en la ronda siguiente"
    ],
    "vars": [
      3
    ]
  },
  "tag_meteor": {
    "template": [
      "Otorga gratis un",
      "{C:planet}paquete celestial mega"
    ]
  },
  "tag_negative": {
    "template": [
      "El próximo comodín de la",
      "tienda de la edición base es gratis y",
      "se vuelve {C:dark_edition}negativo"
    ]
  },
  "tag_orbital": {
    "template": [
      "Aumenta {C:attention}#1#",
      "en {C:attention}#2# niveles"
    ],
    "vars": [
      "[mano de la partida]",
      3
    ]
  },
  "tag_polychrome": {
    "template": [
      "El próximo comodín de la",
      "tienda de la edición base es gratis y",
      "se vuelve {C:dark_edition}polícromo"
    ]
  },
  "tag_rare": {
    "template": [
      "La tienda tiene un",
      "{C:red}comodín raro gratis"
    ]
  },
  "tag_skip": {
    "template": [
      "Otorga {C:money}#1# ${} por ciega",
      "omitida en esta partida",
      "{C:inactive}(Otorgará {C:money}#2# ${C:inactive})"
    ],
    "vars": [
      5,
      5
    ]
  },
  "tag_standard": {
    "template": [
      "Otorga gratis un",
      "{C:attention}megapaquete estándar"
    ]
  },
  "tag_top_up": {
    "template": [
      "Genera hasta {C:attention}#1#",
      "comodines {C:blue}comunes{}",
      "{C:inactive}(Debe haber espacio)"
    ],
    "vars": [
      2
    ]
  },
  "tag_uncommon": {
    "template": [
      "La tienda tiene un",
      "{C:green}comodín inusual gratis"
    ]
  },
  "tag_voucher": {
    "template": [
      "Agrega un {C:voucher}vale",
      "en la siguiente tienda"
    ]
  },
  "m_bonus": {
    "template": [
      "{C:chips}+#1# fichas{} extra"
    ],
    "vars": [
      30
    ]
  },
  "m_glass": {
    "template": [
      "{X:mult,C:white} X#1# {} multi",
      "{C:green}#2# en #3#{} probabilidades",
      "de destruir la carta"
    ],
    "vars": [
      2,
      1,
      4
    ]
  },
  "m_gold": {
    "template": [
      "{C:money}#1# ${} si esta",
      "carta está en tu mano",
      "al final de la ronda"
    ],
    "vars": [
      3
    ]
  },
  "m_lucky": {
    "template": [
      "{C:green}#1# en #3#{} probabilidades",
      "de {C:mult}+#2#{} multi",
      "{C:green}#1# en #5#{} probabilidades",
      "de ganar {C:money}#4# $"
    ],
    "vars": [
      1,
      20,
      5,
      20,
      15
    ]
  },
  "m_mult": {
    "template": [
      "{C:mult}+#1#{} multi"
    ],
    "vars": [
      4
    ]
  },
  "m_steel": {
    "template": [
      "Multi {X:mult,C:white}X#1#{}",
      "mientras esta carta",
      "esté en tu mano"
    ],
    "vars": [
      1.5
    ]
  },
  "m_stone": {
    "template": [
      "{C:chips}+#1#{} fichas",
      "sin categoría ni palo"
    ],
    "vars": [
      50
    ]
  },
  "m_wild": {
    "template": [
      "Puede usarse",
      "como cualquier palo"
    ]
  },
  "e_base": {
    "template": [
      "Sin efectos adicionales"
    ]
  },
  "e_foil": {
    "template": [
      "{C:chips}+#1#{} fichas"
    ],
    "vars": [
      50
    ]
  },
  "e_holo": {
    "template": [
      "Multi {C:mult}+#1#{}"
    ],
    "vars": [
      10
    ]
  },
  "e_polychrome": {
    "template": [
      "Multi {X:mult,C:white} X#1#{}"
    ],
    "vars": [
      1.5
    ]
  },
  "e_negative": {
    "template": [
      "{C:dark_edition}+#1#{} ranura de comodín"
    ],
    "vars": [
      1
    ]
  },
  "e_negative_consumable": {
    "template": [
      "{C:dark_edition}+#1#{} ranura de consumible"
    ],
    "vars": [
      1
    ]
  },
  "gold_seal": {
    "template": [
      "Gana {C:money}3 ${} cuando",
      "se juega esta carta",
      "y anota puntos"
    ]
  },
  "red_seal": {
    "template": [
      "Reactiva esta",
      "carta {C:attention}1{} vez"
    ]
  },
  "blue_seal": {
    "template": [
      "Crea la carta de {C:planet}planeta{}",
      "para la última {C:attention}mano de póker{}",
      "de la ronda jugada si {C:attention}la tienes{} en la mano",
      "{C:inactive}(Debe haber espacio)"
    ]
  },
  "purple_seal": {
    "template": [
      "Crea una carta de {C:tarot}tarot{}",
      "cuando {C:attention}se descarta",
      "{C:inactive}(Debe haber espacio)"
    ]
  },
  "b_red": {
    "template": [
      "{C:red}+#1#{} descarte",
      "en cada ronda"
    ],
    "vars": [
      1
    ]
  },
  "red": {
    "template": [
      "{C:red}+#1#{} descarte",
      "en cada ronda"
    ],
    "vars": [
      1
    ]
  },
  "b_blue": {
    "template": [
      "{C:blue}+#1#{} mano",
      "en cada ronda"
    ],
    "vars": [
      1
    ]
  },
  "blue": {
    "template": [
      "{C:blue}+#1#{} mano",
      "en cada ronda"
    ],
    "vars": [
      1
    ]
  },
  "b_yellow": {
    "template": [
      "Comienza con",
      "{C:money}#1# $ extra"
    ],
    "vars": [
      10
    ]
  },
  "yellow": {
    "template": [
      "Comienza con",
      "{C:money}#1# $ extra"
    ],
    "vars": [
      10
    ]
  },
  "b_green": {
    "template": [
      "Al final de cada ronda:",
      "{C:money}#1# ${s:0.85} por {C:blue}mano restante",
      "{C:money}#2# ${s:0.85} por {C:red}descarte restante",
      "No ganas {C:attention}interés"
    ],
    "vars": [
      2,
      1
    ]
  },
  "green": {
    "template": [
      "Al final de cada ronda:",
      "{C:money}#1# ${s:0.85} por {C:blue}mano restante",
      "{C:money}#2# ${s:0.85} por {C:red}descarte restante",
      "No ganas {C:attention}interés"
    ],
    "vars": [
      2,
      1
    ]
  },
  "b_black": {
    "template": [
      "{C:attention}+#1#{} ranura(s) de comodín",
      "",
      "{C:blue}-#2#{} mano",
      "en cada ronda"
    ],
    "vars": [
      1,
      1
    ]
  },
  "black": {
    "template": [
      "{C:attention}+#1#{} ranura(s) de comodín",
      "",
      "{C:blue}-#2#{} mano",
      "en cada ronda"
    ],
    "vars": [
      1,
      1
    ]
  },
  "b_magic": {
    "template": [
      "Comienza la partida",
      "con el vale {C:tarot,T:v_crystal_ball}#1#{}",
      "y {C:attention}2{} copias",
      "de {C:tarot,T:c_fool}#2#"
    ],
    "vars": [
      "Bola de cristal",
      "El loco"
    ]
  },
  "magic": {
    "template": [
      "Comienza la partida",
      "con el vale {C:tarot,T:v_crystal_ball}#1#{}",
      "y {C:attention}2{} copias",
      "de {C:tarot,T:c_fool}#2#"
    ],
    "vars": [
      "Bola de cristal",
      "El loco"
    ]
  },
  "b_nebula": {
    "template": [
      "Comienza la partida",
      "con el vale {C:planet,T:v_telescope}#1#{}",
      "",
      "{C:red}#2#{} ranura de consumible"
    ],
    "vars": [
      "Telescopio",
      -1
    ]
  },
  "nebula": {
    "template": [
      "Comienza la partida",
      "con el vale {C:planet,T:v_telescope}#1#{}",
      "",
      "{C:red}#2#{} ranura de consumible"
    ],
    "vars": [
      "Telescopio",
      -1
    ]
  },
  "b_ghost": {
    "template": [
      "Las cartas {C:spectral}espectrales{} pueden",
      "aparecer en la tienda,",
      "comienza con una carta de {C:spectral,T:c_hex}maleficio{}"
    ]
  },
  "ghost": {
    "template": [
      "Las cartas {C:spectral}espectrales{} pueden",
      "aparecer en la tienda,",
      "comienza con una carta de {C:spectral,T:c_hex}maleficio{}"
    ]
  },
  "b_abandoned": {
    "template": [
      "Comienza la partida sin",
      "ninguna carta de {C:attention}figura",
      "en tu baraja"
    ]
  },
  "abandoned": {
    "template": [
      "Comienza la partida sin",
      "ninguna carta de {C:attention}figura",
      "en tu baraja"
    ]
  },
  "b_checkered": {
    "template": [
      "Comienza la partida con",
      "{C:attention}26{C:spades} espadas{} y",
      "{C:attention}26{C:hearts} corazones{} en la baraja"
    ]
  },
  "checkered": {
    "template": [
      "Comienza la partida con",
      "{C:attention}26{C:spades} espadas{} y",
      "{C:attention}26{C:hearts} corazones{} en la baraja"
    ]
  },
  "b_zodiac": {
    "template": [
      "Comienza la partida con",
      "{C:tarot,T:v_tarot_merchant}#1#{},",
      "{C:planet,T:v_planet_merchant}#2#{},",
      "y {C:attention,T:v_overstock_norm}#3#"
    ],
    "vars": [
      "Mercader de tarot",
      "Mercader de planetas",
      "Excedente"
    ]
  },
  "zodiac": {
    "template": [
      "Comienza la partida con",
      "{C:tarot,T:v_tarot_merchant}#1#{},",
      "{C:planet,T:v_planet_merchant}#2#{},",
      "y {C:attention,T:v_overstock_norm}#3#"
    ],
    "vars": [
      "Mercader de tarot",
      "Mercader de planetas",
      "Excedente"
    ]
  },
  "b_painted": {
    "template": [
      "{C:attention}+#1#{} tamaño de mano",
      "{C:red}#2#{} ranuras de comodín"
    ],
    "vars": [
      2,
      -1
    ]
  },
  "painted": {
    "template": [
      "{C:attention}+#1#{} tamaño de mano",
      "{C:red}#2#{} ranuras de comodín"
    ],
    "vars": [
      2,
      -1
    ]
  },
  "b_anaglyph": {
    "template": [
      "Después de derrotar a cada",
      "{C:attention}ciega jefe{}, gana 1",
      "{C:attention,T:tag_double}#1#"
    ],
    "vars": [
      "Etiqueta doble"
    ]
  },
  "anaglyph": {
    "template": [
      "Después de derrotar a cada",
      "{C:attention}ciega jefe{}, gana 1",
      "{C:attention,T:tag_double}#1#"
    ],
    "vars": [
      "Etiqueta doble"
    ]
  },
  "b_plasma": {
    "template": [
      "Equilibra las {C:blue}fichas{} y",
      "el {C:red}multi{} cuando calcula",
      "los puntos de cada mano jugada",
      "{C:red}X#1#{} tamaño base de la ciega"
    ],
    "vars": [
      2
    ]
  },
  "plasma": {
    "template": [
      "Equilibra las {C:blue}fichas{} y",
      "el {C:red}multi{} cuando calcula",
      "los puntos de cada mano jugada",
      "{C:red}X#1#{} tamaño base de la ciega"
    ],
    "vars": [
      2
    ]
  },
  "b_erratic": {
    "template": [
      "Todas las {C:attention}categorías{} y",
      "los {C:attention}palos{} en la baraja",
      "se aleatorizan"
    ]
  },
  "erratic": {
    "template": [
      "Todas las {C:attention}categorías{} y",
      "los {C:attention}palos{} en la baraja",
      "se aleatorizan"
    ]
  },
  "small": {
    "template": [
      "Objetivo: {C:attention}1X{} base del ante",
      "Premio base: {C:money}3 ${}"
    ]
  },
  "big": {
    "template": [
      "Objetivo: {C:attention}1,5X{} base del ante",
      "Premio base: {C:money}4 ${}"
    ]
  },
  "the_hook": {
    "template": [
      "Descarta {C:attention}2 cartas{} al azar",
      "por cada mano jugada"
    ]
  },
  "the_ox": {
    "template": [
      "Si se juega la {C:attention}mano indicada{},",
      "deja el dinero en {C:money}0 ${}"
    ]
  },
  "the_house": {
    "template": [
      "La {C:attention}primera mano{}",
      "se saca boca abajo"
    ]
  },
  "the_wall": {
    "template": [
      "Ciega {C:attention}extra grande{} ({C:red}4X{} base)"
    ]
  },
  "the_wheel": {
    "template": [
      "{C:green}1 en 7{} cartas se saca",
      "boca abajo"
    ]
  },
  "the_arm": {
    "template": [
      "{C:attention}Disminuye el nivel{}",
      "de la mano de póker jugada"
    ]
  },
  "the_club": {
    "template": [
      "Todos los {C:clubs}Tréboles{}",
      "se debilitan"
    ]
  },
  "the_fish": {
    "template": [
      "Las cartas se sacan {C:attention}boca abajo{}",
      "tras cada mano jugada"
    ]
  },
  "the_psychic": {
    "template": [
      "Debes jugar {C:attention}5 cartas{}"
    ]
  },
  "the_goad": {
    "template": [
      "Todas las {C:spades}Picas{}",
      "se debilitan"
    ]
  },
  "the_water": {
    "template": [
      "Comienza con",
      "{C:red}0 descartes{}"
    ]
  },
  "the_window": {
    "template": [
      "Todos los {C:diamonds}Diamantes{}",
      "se debilitan"
    ]
  },
  "the_manacle": {
    "template": [
      "{C:attention}-1{} de tamaño de mano"
    ]
  },
  "the_eye": {
    "template": [
      "Los {C:attention}tipos de manos{}",
      "no se repiten en esta ronda"
    ]
  },
  "the_mouth": {
    "template": [
      "Juega {C:attention}1 solo tipo{}",
      "de mano en esta ronda"
    ]
  },
  "the_plant": {
    "template": [
      "Todas las {C:attention}cartas de figuras{}",
      "se debilitan"
    ]
  },
  "the_serpent": {
    "template": [
      "Después de jugar o descartar,",
      "siempre saca {C:attention}3 cartas{}"
    ]
  },
  "the_pillar": {
    "template": [
      "Las cartas que se jugaron antes",
      "en esta apuesta inicial {C:attention}se debilitan{}"
    ]
  },
  "the_needle": {
    "template": [
      "Reduce a {C:blue}1{} las manos",
      "disponibles para jugar esta ronda"
    ]
  },
  "the_head": {
    "template": [
      "Todos los {C:hearts}Corazones{}",
      "se debilitan"
    ]
  },
  "the_tooth": {
    "template": [
      "Pierde {C:money}1 ${}",
      "por carta jugada"
    ]
  },
  "the_flint": {
    "template": [
      "Las {C:chips}fichas base{} y el {C:mult}multi{}",
      "se dividen a la mitad"
    ]
  },
  "the_mark": {
    "template": [
      "Todas las {C:attention}cartas de figuras{}",
      "boca abajo"
    ]
  },
  "amber_acorn": {
    "template": [
      "Voltea y mezcla",
      "todos los {C:attention}comodines{}"
    ]
  },
  "verdant_leaf": {
    "template": [
      "Todas las cartas se debilitan",
      "hasta que se venda {C:attention}1 comodín{}"
    ]
  },
  "violet_vessel": {
    "template": [
      "Ciega {C:attention}muy grande{} ({C:red}6X{} base)"
    ]
  },
  "crimson_heart": {
    "template": [
      "Se inhabilita {C:attention}un comodín{}",
      "al azar en cada mano"
    ]
  },
  "cerulean_bell": {
    "template": [
      "Fuerza {C:attention}1 carta{}",
      "a que se seleccione siempre"
    ]
  },
  "j_misprint": {
    "template": [
      "{C:mult}+0–23{} multi aleatorio",
      "por mano"
    ]
  }
};
