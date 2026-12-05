/** kon-dc: texts of the events block, [English, Spanish, Portuguese] (see dc.i18n.texts.ts). */
export const TEXTS_EVENTS: ReadonlyArray<readonly [string, string, string]> = [
  // ── Commands ──
  ["Events with sign-ups", "Eventos con inscripciones", "Eventos com inscrições"],
  ["Create an event (opens a form)", "Crea un evento (abre un formulario)", "Crie um evento (abre um formulário)"],
  ["Where to post the card (this channel if empty)", "Dónde publicar la tarjeta (este canal si lo dejas vacío)", "Onde publicar o cartão (este canal se vazio)"],
  ["A role to mention on the card and in reminders", "Un rol que mencionar en la tarjeta y en los recordatorios", "Um cargo a mencionar no cartão e nos lembretes"],
  ["Does it repeat?", "¿Se repite?", "Ele se repete?"],
  ["A role Going members get until it ends", "Un rol que reciben los que van hasta que termine", "Um cargo que quem vai recebe até o fim"],
  ["Remind in the channel instead of by DM", "Recordar en el canal en vez de por MD", "Lembrar no canal em vez de por DM"],
  ["Upcoming events in this server", "Próximos eventos de este servidor", "Próximos eventos deste servidor"],
  ["Change an event (opens the form)", "Cambia un evento (abre el formulario)", "Altere um evento (abre o formulário)"],
  ["Cancel an event", "Cancela un evento", "Cancele um evento"],
  ["A calendar file for an event", "Un archivo de calendario para un evento", "Um arquivo de calendário para um evento"],
  ["The event's id (on its card)", "El id del evento (en su tarjeta)", "O id do evento (no cartão)"],

  // ── The form ──
  ["New event", "Nuevo evento", "Novo evento"],
  ["Edit event", "Editar evento", "Editar evento"],
  ["Title", "Título", "Título"],
  ["Description", "Descripción", "Descrição"],
  ["Start (YYYY-MM-DD HH:mm)", "Inicio (AAAA-MM-DD HH:mm)", "Início (AAAA-MM-DD HH:mm)"],
  ["Duration in minutes", "Duración en minutos", "Duração em minutos"],
  ["Capacity (0 = no limit)", "Plazas (0 = sin límite)", "Vagas (0 = sem limite)"],
  ["An event needs a title.", "Un evento necesita un título.", "Um evento precisa de um título."],
  [
    "Write the start as YYYY-MM-DD HH:mm, like 2026-12-24 20:00.",
    "Escribe el inicio como AAAA-MM-DD HH:mm, por ejemplo 2026-12-24 20:00.",
    "Escreva o início como AAAA-MM-DD HH:mm, por exemplo 2026-12-24 20:00.",
  ],
  ["The duration is a number of minutes from 1 to 43200.", "La duración es un número de minutos de 1 a 43200.", "A duração é um número de minutos de 1 a 43200."],
  ["The capacity is a number from 0 (no limit) to 1000.", "Las plazas son un número de 0 (sin límite) a 1000.", "As vagas são um número de 0 (sem limite) a 1000."],
  ["The start must be in the future.", "El inicio tiene que ser en el futuro.", "O início precisa ser no futuro."],
  ["This form is old: run /event create again.", "Este formulario es antiguo: vuelve a usar /event create.", "Este formulário é antigo: use /event create de novo."],
  ["I could not open the form. Try again.", "No pude abrir el formulario. Inténtalo de nuevo.", "Não consegui abrir o formulário. Tente de novo."],

  // ── Staff ──
  [
    "Only members with Manage Events or an event creator role can create events.",
    "Solo los miembros con Gestionar eventos o un rol de creador de eventos pueden crear eventos.",
    "Só membros com Gerenciar eventos ou um cargo de criador de eventos podem criar eventos.",
  ],
  [
    "Only the event's creator and the staff (Manage Events) can change it.",
    "Solo quien creó el evento y el staff (Gestionar eventos) pueden cambiarlo.",
    "Só quem criou o evento e a equipe (Gerenciar eventos) podem alterá-lo.",
  ],
  [
    "This server has {n} upcoming events, the most it can have.",
    "Este servidor tiene {n} eventos próximos, el máximo que puede tener.",
    "Este servidor tem {n} eventos próximos, o máximo que pode ter.",
  ],
  [
    "I could not post in <#{channel}>: I need to see it and send messages there.",
    "No pude publicar en <#{channel}>: necesito verlo y enviar mensajes allí.",
    "Não consegui publicar em <#{channel}>: preciso vê-lo e enviar mensagens lá.",
  ],
  [
    "Event `{id}` posted in <#{channel}>; it starts <t:{at}:R>.",
    "Evento `{id}` publicado en <#{channel}>; empieza <t:{at}:R>.",
    "Evento `{id}` publicado em <#{channel}>; começa <t:{at}:R>.",
  ],
  ["Event `{id}` updated.", "Evento `{id}` actualizado.", "Evento `{id}` atualizado."],
  ["Event `{id}` cancelled.", "Evento `{id}` cancelado.", "Evento `{id}` cancelado."],
  ["No event with that id.", "No hay ningún evento con ese id.", "Não há nenhum evento com esse id."],
  ["No upcoming event with that id.", "No hay ningún evento próximo con ese id.", "Não há nenhum evento próximo com esse id."],
  ["No upcoming events in this server.", "No hay eventos próximos en este servidor.", "Não há eventos próximos neste servidor."],
  ["Upcoming events ({n})", "Próximos eventos ({n})", "Próximos eventos ({n})"],
  [
    "`{id}` **{title}** <t:{at}:F> (<t:{at}:R>) · {going} going",
    "`{id}` **{title}** <t:{at}:F> (<t:{at}:R>) · van {going}",
    "`{id}` **{title}** <t:{at}:F> (<t:{at}:R>) · vão {going}",
  ],
  [
    "Add **{title}** to your calendar: open the file, or import it in Google Calendar or Outlook.",
    "Añade **{title}** a tu calendario: abre el archivo o impórtalo en Google Calendar u Outlook.",
    "Adicione **{title}** à sua agenda: abra o arquivo ou importe-o no Google Agenda ou no Outlook.",
  ],

  // ── The card ──
  ["Nobody yet", "Nadie todavía", "Ninguém ainda"],
  ["and {n} more", "y {n} más", "e mais {n}"],
  ["Repeats daily", "Se repite cada día", "Repete todo dia"],
  ["Repeats weekly", "Se repite cada semana", "Repete toda semana"],
  ["Repeats every two weeks", "Se repite cada dos semanas", "Repete a cada duas semanas"],
  ["Repeats monthly", "Se repite cada mes", "Repete todo mês"],
  ["This event was cancelled.", "Este evento se canceló.", "Este evento foi cancelado."],
  ["This event has ended.", "Este evento terminó.", "Este evento terminou."],
  ["Starts <t:{at}:F> (<t:{at}:R>)", "Empieza <t:{at}:F> (<t:{at}:R>)", "Começa <t:{at}:F> (<t:{at}:R>)"],
  ["Lasts {minutes} min", "Dura {minutes} min", "Dura {minutes} min"],
  ["Going members get <@&{role}>", "Los que van reciben <@&{role}>", "Quem vai recebe <@&{role}>"],
  ["✅ Going ({n}/{cap})", "✅ Van ({n}/{cap})", "✅ Vão ({n}/{cap})"],
  ["✅ Going ({n})", "✅ Van ({n})", "✅ Vão ({n})"],
  ["❔ Maybe ({n})", "❔ Quizás ({n})", "❔ Talvez ({n})"],
  ["❌ Not going ({n})", "❌ No van ({n})", "❌ Não vão ({n})"],
  ["⏳ Waitlist ({n})", "⏳ Lista de espera ({n})", "⏳ Lista de espera ({n})"],
  ["Event id {id} · series {series}", "Id del evento {id} · serie {series}", "Id do evento {id} · série {series}"],
  ["Going", "Voy", "Vou"],
  ["Maybe", "Quizás", "Talvez"],
  ["Not going", "No voy", "Não vou"],

  // ── Answers ──
  ["This event is not open any more.", "Este evento ya no está abierto.", "Este evento não está mais aberto."],
  ["You are already going.", "Ya estás apuntado.", "Você já está inscrito."],
  ["You are already on the waitlist (#{n}).", "Ya estás en la lista de espera (#{n}).", "Você já está na lista de espera (#{n})."],
  ["You are going! See you <t:{at}:R>.", "¡Vas! Nos vemos <t:{at}:R>.", "Você vai! Até <t:{at}:R>."],
  ["Going is full: you are #{n} on the waitlist.", "No quedan plazas: eres el #{n} en la lista de espera.", "Não há mais vagas: você é o #{n} na lista de espera."],
  ["That is already your answer.", "Esa ya es tu respuesta.", "Essa já é a sua resposta."],
  ["Marked as maybe.", "Marcado como quizás.", "Marcado como talvez."],
  ["Marked as not going.", "Marcado como no voy.", "Marcado como não vou."],

  // ── DMs and reminders ──
  [
    "A place opened up: you are now going to **{title}** (<t:{at}:F>).",
    "Se liberó una plaza: ahora vas a **{title}** (<t:{at}:F>).",
    "Abriu uma vaga: agora você vai a **{title}** (<t:{at}:F>).",
  ],
  ["⏰ **{title}** starts <t:{at}:R> (<t:{at}:F>).", "⏰ **{title}** empieza <t:{at}:R> (<t:{at}:F>).", "⏰ **{title}** começa <t:{at}:R> (<t:{at}:F>)."],
  ["**{title}** (<t:{at}:F>) was cancelled.", "**{title}** (<t:{at}:F>) se canceló.", "**{title}** (<t:{at}:F>) foi cancelado."],

  // The calendar feed (/events-feed)
  [
    "Staff: the address of this server's calendar feed (Google Calendar: From URL)",
    "Staff: la dirección del calendario de este servidor para suscribirse (Google Calendar: Desde URL)",
    "Equipe: o endereço do calendário deste servidor para assinar (Google Agenda: Do URL)",
  ],
  ["Replace the address: the old one stops working", "Cambia la dirección: la anterior deja de funcionar", "Troque o endereço: o antigo deixa de funcionar"],
  ["This server's calendar feed:", "El calendario de este servidor para suscribirse:", "O calendário deste servidor para assinar:"],
  [
    "New calendar feed address. The old one no longer works: calendars that used it must subscribe again.",
    "Nueva dirección del calendario. La anterior ya no funciona: los calendarios que la usaban deben suscribirse de nuevo.",
    "Novo endereço do calendário. O antigo não funciona mais: as agendas que o usavam precisam assinar de novo.",
  ],
  [
    "Put this installation's public address (the one that serves /api/dc) in front of it.",
    "Pon delante la dirección pública de esta instalación (la que sirve /api/dc).",
    "Coloque na frente o endereço público desta instalação (o que serve /api/dc).",
  ],
  [
    "In Google Calendar: Other calendars → + → From URL, and paste it. Calendar apps refresh it every few hours.",
    "En Google Calendar: Otros calendarios → + → Desde URL, y pégala. Las apps de calendario la actualizan cada pocas horas.",
    "No Google Agenda: Outras agendas → + → Do URL, e cole. Os apps de agenda o atualizam a cada poucas horas.",
  ],
  [
    "Anyone with this address can read the server's events: share it only with members, and run /events-feed regenerate:True if it leaks.",
    "Cualquiera con esta dirección puede leer los eventos del servidor: compártela solo con miembros, y usa /events-feed regenerate:True si se filtra.",
    "Qualquer pessoa com este endereço pode ler os eventos do servidor: compartilhe só com membros, e use /events-feed regenerate:True se vazar.",
  ],
  ["Events of {server}", "Eventos de {server}", "Eventos de {server}"],
  ["Discord events", "Eventos de Discord", "Eventos do Discord"],
];
