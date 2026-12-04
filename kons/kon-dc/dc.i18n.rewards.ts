/** kon-dc: texts of the rewards block, [English, Spanish, Portuguese] (see dc.i18n.texts.ts). */
export const TEXTS_REWARDS: ReadonlyArray<readonly [string, string, string]> = [
  // ── Levels: rank card colours ──
  ["Rank card colours are set by the server here.", "Aquí los colores de la tarjeta de rango los pone el servidor.", "Aqui as cores do cartão de rank são definidas pelo servidor."],
  ["Your rank card is back to the server's colours.", "Tu tarjeta de rango vuelve a los colores del servidor.", "Seu cartão de rank voltou às cores do servidor."],
  ["Write a colour as #rrggbb, e.g. #ff8800.", "Escribe un color como #rrggbb, p. ej. #ff8800.", "Escreva uma cor como #rrggbb, ex.: #ff8800."],
  ["Give a colour, a background, or reset.", "Indica un color, un fondo o reset.", "Informe uma cor, um fundo ou reset."],
  ["Your rank card now uses {colours}.", "Tu tarjeta de rango ahora usa {colours}.", "Seu cartão de rank agora usa {colours}."],
  ["A rank card", "Una tarjeta de rango", "Um cartão de rank"],
  ["Your rank card's colours", "Los colores de tu tarjeta de rango", "As cores do seu cartão de rank"],
  ["Accent colour, #rrggbb", "Color de acento, #rrggbb", "Cor de destaque, #rrggbb"],
  ["Background colour, #rrggbb", "Color de fondo, #rrggbb", "Cor de fundo, #rrggbb"],
  ["Back to the server's colours", "Volver a los colores del servidor", "Voltar às cores do servidor"],

  // ── Levels: weekly and monthly ──
  ["Levels this week", "Niveles de esta semana", "Níveis desta semana"],
  ["Levels this month", "Niveles de este mes", "Níveis deste mês"],
  ["{xp} XP earned", "{xp} XP ganada", "{xp} XP ganho"],
  ["Most XP last week", "Más XP la semana pasada", "Mais XP na semana passada"],
  ["Most XP last month", "Más XP el mes pasado", "Mais XP no mês passado"],
  ["All time (default), this week or this month", "Desde siempre (por defecto), esta semana o este mes", "Desde sempre (padrão), esta semana ou este mês"],

  // ── Levels: staff ──
  ["Give or take a member's XP", "Da o quita XP a un miembro", "Dê ou tire XP de um membro"],
  ["Take everyone's XP back to 0 (asks to confirm)", "Devuelve a 0 la XP de todos (pide confirmar)", "Volta a XP de todos para 0 (pede confirmação)"],
  [
    "This takes **every member's XP** in this server back to 0 (this week's and this month's too). Level roles stay. It cannot be undone.",
    "Esto devuelve a 0 **la XP de todos los miembros** de este servidor (también la de esta semana y este mes). Los roles de nivel se quedan. No se puede deshacer.",
    "Isto volta a 0 **a XP de todos os membros** deste servidor (também a desta semana e deste mês). Os cargos de nível ficam. Não pode ser desfeito.",
  ],
  ["Reset all XP", "Reiniciar toda la XP", "Zerar toda a XP"],
  ["Nothing was reset.", "No se reinició nada.", "Nada foi zerado."],
  ["This confirmation expired: run /xp-reset again.", "Esta confirmación caducó: vuelve a usar /xp-reset.", "Esta confirmação expirou: use /xp-reset de novo."],
  ["A reset started a moment ago.", "Un reinicio empezó hace un momento.", "Um reset começou há pouco."],
  ["Resetting everyone's XP. I will say here when it is done.", "Reiniciando la XP de todos. Avisaré aquí cuando termine.", "Zerando a XP de todos. Aviso aqui quando terminar."],
  ["XP reset: {n} members are back to 0.", "XP reiniciada: {n} miembros vuelven a 0.", "XP zerada: {n} membros voltaram a 0."],

  // ── Giveaways: entry requirements ──
  ["Members with <@&{role}> cannot enter this giveaway.", "Los miembros con <@&{role}> no pueden entrar en este sorteo.", "Membros com <@&{role}> não podem entrar neste sorteio."],
  [
    "Your account must be at least {days} days old to enter; it is {age} days old.",
    "Tu cuenta debe tener al menos {days} días para entrar; tiene {age} días.",
    "Sua conta precisa ter pelo menos {days} dias para entrar; ela tem {age} dias.",
  ],
  [
    "You need {n} messages in the last {days} days to enter; you have {have}.",
    "Necesitas {n} mensajes en los últimos {days} días para entrar; tienes {have}.",
    "Você precisa de {n} mensagens nos últimos {days} dias para entrar; você tem {have}.",
  ],
  [
    "You need {n} messages in this server to enter; you have {have}.",
    "Necesitas {n} mensajes en este servidor para entrar; tienes {have}.",
    "Você precisa de {n} mensagens neste servidor para entrar; você tem {have}.",
  ],
  ["Not for <@&{role}>", "No para <@&{role}>", "Não para <@&{role}>"],
  ["Accounts at least {days} days old", "Cuentas de al menos {days} días", "Contas com pelo menos {days} dias"],
  ["At least {n} messages in the last {days} days", "Al menos {n} mensajes en los últimos {days} días", "Pelo menos {n} mensagens nos últimos {days} dias"],
  ["At least {n} messages in this server", "Al menos {n} mensajes en este servidor", "Pelo menos {n} mensagens neste servidor"],
  ["Least account age to enter, in days", "Antigüedad mínima de la cuenta para entrar, en días", "Idade mínima da conta para entrar, em dias"],
  ["Least messages in this server to enter", "Mensajes mínimos en este servidor para entrar", "Mensagens mínimas neste servidor para entrar"],
  ["Count those messages over the last N days", "Cuenta esos mensajes en los últimos N días", "Conta essas mensagens nos últimos N dias"],
  ["Members with this role may not enter", "Los miembros con este rol no pueden entrar", "Membros com este cargo não podem entrar"],

  // ── Suggestions: verdicts ──
  ["Status", "Estado", "Status"],
  ["Decided by", "Decidido por", "Decidido por"],
  ["Approved", "Aprobada", "Aprovada"],
  ["Denied", "Rechazada", "Recusada"],
  ["Under consideration", "En consideración", "Em análise"],
  ["Implemented", "Implementada", "Implementada"],
  ["Only the staff (Manage Server) and suggestion staff can do that.", "Solo el staff (Gestionar servidor) y el staff de sugerencias pueden hacer eso.", "Só a staff (Gerenciar servidor) e a staff de sugestões podem fazer isso."],
  [
    "I have no suggestion #{n} (suggestions posted before verdicts existed cannot get one).",
    "No tengo la sugerencia #{n} (las publicadas antes de que existieran los veredictos no pueden recibir uno).",
    "Não tenho a sugestão #{n} (as publicadas antes de existirem veredictos não podem receber um).",
  ],
  ["I could not edit suggestion #{n}: was its message deleted?", "No pude editar la sugerencia #{n}: ¿se borró su mensaje?", "Não consegui editar a sugestão #{n}: a mensagem foi apagada?"],
  ["Your suggestion #{n} is now: **{status}**.", "Tu sugerencia #{n} ahora está: **{status}**.", "Sua sugestão #{n} agora está: **{status}**."],
  ["Reason: {reason}", "Motivo: {reason}", "Motivo: {reason}"],
  ["Suggestion #{n} is now: {status}.", "La sugerencia #{n} ahora está: {status}.", "A sugestão #{n} agora está: {status}."],
  ["Staff: a verdict on a suggestion", "Staff: un veredicto sobre una sugerencia", "Staff: um veredicto sobre uma sugestão"],
  ["Approve it", "Aprobarla", "Aprová-la"],
  ["Deny it", "Rechazarla", "Recusá-la"],
  ["Mark it under consideration", "Marcarla en consideración", "Marcá-la em análise"],
  ["Mark it implemented", "Marcarla implementada", "Marcá-la implementada"],
  ["Its number, as on the card", "Su número, como en la tarjeta", "O número dela, como no cartão"],
  ["Why (shown on the card)", "Por qué (se muestra en la tarjeta)", "Por quê (aparece no cartão)"],
];
