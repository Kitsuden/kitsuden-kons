/** kon-dc: texts of the filters block, [English, Spanish, Portuguese] (see dc.i18n.texts.ts). */
export const TEXTS_FILTERS: ReadonlyArray<readonly [string, string, string]> = [
  // ── Text filters ──
  ["a suspected scam link", "un enlace sospechoso de estafa", "um link suspeito de golpe"],
  ["a link to a blocked site", "un enlace a un sitio bloqueado", "um link para um site bloqueado"],
  ["zalgo text", "texto zalgo", "texto zalgo"],
  ["the same message repeated", "el mismo mensaje repetido", "a mesma mensagem repetida"],
  ["too many capital letters", "demasiadas mayúsculas", "letras maiúsculas demais"],
  ["too many emojis", "demasiados emojis", "emojis demais"],
  ["too many lines", "demasiadas líneas", "linhas demais"],
  ["Discord does not know that member here anymore.", "Discord ya no conoce a ese miembro aquí.", "O Discord não conhece mais esse membro aqui."],
  ["You cannot act on your own message here.", "No puedes actuar sobre tu propio mensaje aquí.", "Você não pode agir sobre a sua própria mensagem aqui."],
  ["That member is protected.", "Ese miembro está protegido.", "Esse membro está protegido."],
  ["That member's highest role is not below yours.", "El rol más alto de ese miembro no está por debajo del tuyo.", "O cargo mais alto desse membro não está abaixo do seu."],
  ["deleted", "borrado", "apagada"],
  ["Your message in <#{channel}> was removed: {reason}.", "Tu mensaje en <#{channel}> fue eliminado: {reason}.", "Sua mensagem em <#{channel}> foi removida: {reason}."],
  ["timed out for {time}", "aislado durante {time}", "silenciado por {time}"],
  ["strike {n} of {max}", "falta {n} de {max}", "advertência {n} de {max}"],
  ["Member: <@{who}> · Channel: <#{channel}>", "Miembro: <@{who}> · Canal: <#{channel}>", "Membro: <@{who}> · Canal: <#{channel}>"],
  ["Why: {reason}", "Motivo: {reason}", "Motivo: {reason}"],
  ["Done: {what}", "Hecho: {what}", "Feito: {what}"],
  ["Message filtered", "Mensaje filtrado", "Mensagem filtrada"],
  ["Timeout 10m", "Aislar 10 min", "Silenciar 10 min"],
  ["Kick", "Expulsar", "Expulsar"],
  ["Ban", "Banear", "Banir"],
  ["Dismiss", "Descartar", "Descartar"],
  ["Dismissed by **{who}**.", "Descartado por **{who}**.", "Descartado por **{who}**."],
  ["<@{target}> timed out for 10 minutes by **{who}**.", "<@{target}> aislado 10 minutos por **{who}**.", "<@{target}> silenciado por 10 minutos por **{who}**."],
  ["<@{target}> removed by **{who}**.", "<@{target}> expulsado por **{who}**.", "<@{target}> expulso por **{who}**."],
  ["<@{target}> banned by **{who}**.", "<@{target}> baneado por **{who}**.", "<@{target}> banido por **{who}**."],

  // ── Channel rules ──
  ["softban", "softban (baneo y desbaneo)", "softban (banir e desbanir)"],
  ["I could not act ({error})", "No pude actuar ({error})", "Não consegui agir ({error})"],
  ["Honeypot", "Trampa", "Armadilha"],
  ["<@{who}> wrote in <#{channel}>: {outcome}.", "<@{who}> escribió en <#{channel}>: {outcome}.", "<@{who}> escreveu em <#{channel}>: {outcome}."],
  [
    "<@{who}>, this channel is for images, files and links only.",
    "<@{who}>, este canal es solo para imágenes, archivos y enlaces.",
    "<@{who}>, este canal é só para imagens, arquivos e links.",
  ],

  // ── Nicknames ──
  ["Staff: fix hoisted and unreadable names of every member", "Staff: corrige los nombres que se cuelan arriba o no se leen", "Staff: corrige nomes que furam a fila ou não se leem"],
  ["Dehoist and sanitize are both off in the settings.", "Dehoist y limpieza están apagados en los ajustes.", "Dehoist e limpeza estão desligados nas configurações."],
  ["A sweep is already running.", "Ya hay un barrido en marcha.", "Já há uma varredura em andamento."],
  [
    "Sweeping the member list in the background; I will post the result here.",
    "Reviso la lista de miembros en segundo plano; publicaré el resultado aquí.",
    "Revisando a lista de membros em segundo plano; vou postar o resultado aqui.",
  ],
  ["Dehoist finished: {changed} of {seen} names changed.", "Dehoist terminado: {changed} de {seen} nombres cambiados.", "Dehoist concluído: {changed} de {seen} nomes alterados."],

  // ── Security: dangerous permissions and the vanity URL ──
  ["A trusted member did it: left as it is.", "Lo hizo un miembro de confianza: se deja como está.", "Um membro de confiança fez isso: ficou como está."],
  ["I took them back.", "Los quité.", "Eu os retirei."],
  [
    "I could not take them back ({error}): my role must be above that role.",
    "No pude quitarlos ({error}): mi rol debe estar por encima de ese rol.",
    "Não consegui retirá-los ({error}): meu cargo precisa estar acima desse cargo.",
  ],
  ["Dangerous permissions given", "Permisos peligrosos otorgados", "Permissões perigosas concedidas"],
  ["<@{who}> gave the role <@&{role}>: {perms}.", "<@{who}> dio al rol <@&{role}>: {perms}.", "<@{who}> deu ao cargo <@&{role}>: {perms}."],
  ["I took the role back.", "Quité el rol.", "Eu retirei o cargo."],
  [
    "I could not take the role back ({error}): my role must be above it.",
    "No pude quitar el rol ({error}): mi rol debe estar por encima.",
    "Não consegui retirar o cargo ({error}): meu cargo precisa estar acima dele.",
  ],
  ["Dangerous role given", "Rol peligroso otorgado", "Cargo perigoso concedido"],
  ["<@{who}> gave <@{member}>: {roles}.", "<@{who}> dio a <@{member}>: {roles}.", "<@{who}> deu a <@{member}>: {roles}."],
  ["(none)", "(ninguna)", "(nenhuma)"],
  ["Vanity URL changed", "La URL personalizada cambió", "A URL personalizada mudou"],
  [
    "The vanity URL went from {old} to {new}. I cannot set it back through Discord's API: check the audit log, and change it in Server Settings if it was not meant.",
    "La URL personalizada pasó de {old} a {new}. No puedo restaurarla con la API de Discord: revisa el registro de auditoría y cámbiala en los Ajustes del servidor si no era intencional.",
    "A URL personalizada passou de {old} para {new}. Não consigo restaurá-la pela API do Discord: confira o registro de auditoria e mude-a nas Configurações do servidor se não foi intencional.",
  ],
];
