/** kon-dc: texts of the community block, [English, Spanish, Portuguese] (see dc.i18n.texts.ts). */
export const TEXTS_COMMUNITY: ReadonlyArray<readonly [string, string, string]> = [
  // welcome card
  ["Welcome to the server!", "¡Bienvenido al servidor!", "Bem-vindo ao servidor!"],
  ["Member #{n}", "Miembro n.º {n}", "Membro nº {n}"],

  // ranks
  ["Roles you can take yourself", "Roles que puedes tomar tú mismo", "Cargos que você pode pegar sozinho"],
  ["The ranks you can join", "Los rangos a los que puedes unirte", "Os ranks em que você pode entrar"],
  ["Take a rank", "Tomar un rango", "Pegar um rank"],
  ["Leave a rank", "Dejar un rango", "Sair de um rank"],
  ["Which rank", "Qué rango", "Qual rank"],
  ["Self-assignable ranks", "Rangos autoasignables", "Ranks autoatribuíveis"],
  ["One rank at a time: joining one leaves the others.", "Un rango a la vez: al unirte a uno dejas los demás.", "Um rank por vez: entrar em um sai dos outros."],
  ["Join with /ranks join, leave with /ranks leave.", "Únete con /ranks join y sal con /ranks leave.", "Entre com /ranks join e saia com /ranks leave."],
  ["There is no rank with that name: /ranks list shows them.", "No hay ningún rango con ese nombre: /ranks list los muestra.", "Não há nenhum rank com esse nome: /ranks list mostra todos."],
  ["You are not in **{name}**.", "No estás en **{name}**.", "Você não está em **{name}**."],
  ["You are already in **{name}**.", "Ya estás en **{name}**.", "Você já está em **{name}**."],
  ["You left **{name}**.", "Dejaste **{name}**.", "Você saiu de **{name}**."],
  ["You joined **{name}**.", "Te uniste a **{name}**.", "Você entrou em **{name}**."],
  ["You joined **{name}** and left {left}.", "Te uniste a **{name}** y dejaste {left}.", "Você entrou em **{name}** e saiu de {left}."],
  [
    "I could not take that role: my role must be above it, with Manage Roles.",
    "No pude quitar ese rol: mi rol debe estar por encima, con Gestionar roles.",
    "Não consegui tirar esse cargo: meu cargo precisa estar acima dele, com Gerenciar cargos.",
  ],

  // bulk roles
  ["Staff: give or take a role from many members", "Staff: dar o quitar un rol a muchos miembros", "Staff: dar ou tirar um cargo de muitos membros"],
  ["Give a role to many members", "Dar un rol a muchos miembros", "Dar um cargo a muitos membros"],
  ["Take a role from many members", "Quitar un rol a muchos miembros", "Tirar um cargo de muitos membros"],
  ["How far the bulk change is", "Cuánto lleva el cambio masivo", "Quanto já avançou a mudança em massa"],
  ["Stop the bulk change", "Detener el cambio masivo", "Parar a mudança em massa"],
  ["Everyone (default), only humans or only bots", "Todos (por defecto), solo humanos o solo bots", "Todos (padrão), só humanos ou só bots"],
  ["Only members who have this role", "Solo miembros que tienen este rol", "Só membros que têm este cargo"],
  ["Giving <@&{role}>", "Dando <@&{role}>", "Dando <@&{role}>"],
  ["Taking <@&{role}>", "Quitando <@&{role}>", "Tirando <@&{role}>"],
  ["still running", "en curso", "em andamento"],
  ["finished", "terminado", "concluído"],
  ["stopped: Discord refused", "detenido: Discord lo rechazó", "parado: o Discord recusou"],
  ["cancelled by the staff", "cancelado por el staff", "cancelado pela staff"],
  [
    "{what} · {state} · {scanned} members read, {changed} changed, {failed} failed · started <t:{at}:R> by <@{by}>",
    "{what} · {state} · {scanned} miembros leídos, {changed} cambiados, {failed} fallidos · empezó <t:{at}:R> por <@{by}>",
    "{what} · {state} · {scanned} membros lidos, {changed} alterados, {failed} com falha · começou <t:{at}:R> por <@{by}>",
  ],
  ["No bulk role change yet.", "Aún no hay ningún cambio masivo de roles.", "Ainda não há nenhuma mudança de cargos em massa."],
  ["No bulk role change is running.", "No hay ningún cambio masivo de roles en curso.", "Nenhuma mudança de cargos em massa está em andamento."],
  ["Cancelled. {changed} members were changed.", "Cancelado. Se cambiaron {changed} miembros.", "Cancelado. {changed} membros foram alterados."],
  [
    "A bulk role change is already running: /roleall status shows it, /roleall cancel stops it.",
    "Ya hay un cambio masivo de roles en curso: /roleall status lo muestra y /roleall cancel lo detiene.",
    "Já há uma mudança de cargos em massa em andamento: /roleall status mostra e /roleall cancel para.",
  ],
  ["Pick the role to give or take.", "Elige el rol que quieres dar o quitar.", "Escolha o cargo para dar ou tirar."],
  ["I could not read the server's roles.", "No pude leer los roles del servidor.", "Não consegui ler os cargos do servidor."],
  [
    "That role is above my highest role: move my role above it first.",
    "Ese rol está por encima de mi rol más alto: primero sube mi rol por encima.",
    "Esse cargo está acima do meu cargo mais alto: primeiro mova meu cargo para cima dele.",
  ],
  [
    "Started: {what}, about {n} members a run. /roleall status shows how far it is.",
    "Empezado: {what}, unos {n} miembros por tanda. /roleall status muestra cuánto lleva.",
    "Começou: {what}, cerca de {n} membros por vez. /roleall status mostra quanto já avançou.",
  ],
];
