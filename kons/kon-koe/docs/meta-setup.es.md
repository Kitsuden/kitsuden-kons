# Conectar WhatsApp, Messenger e Instagram: la app de Meta

Qué crear en Meta y qué pegar en koe, en orden. En inglés: [meta-setup.md](meta-setup.md).

> Esta guía está escrita a partir del código de koe y de la documentación de Meta. Todavía no se ha
> recorrido con una cuenta real de Meta, y Meta cambia los nombres de sus pantallas con frecuencia:
> confía en los nombres de los valores (id del número, token de usuario del sistema…) más que en los
> de los menús.

## Antes de empezar

- Una API de Kitsuden accesible por **HTTPS** desde internet. Meta no llama a `localhost`.
- `KITSUDEN_SECRETS_KEY` definida en la API. Sin ella, koe responde 409 al conectar un canal de Meta.
- koe instalado, y tú como administrador de koe (la vista **koe** del panel de Kitsuden).
- Un portafolio comercial de Meta (business.facebook.com) que administres. Para WhatsApp, un número
  de teléfono que no esté registrado en la app de WhatsApp ni en WhatsApp Business.

## 1. Crear la app de Meta

1. Entra a developers.facebook.com → **Mis apps** → **Crear app**.
2. Elige el tipo **Negocios** y vincúlala a tu portafolio comercial.
3. Agrega los productos que necesites: **WhatsApp**, **Messenger**, **Instagram**.
4. En **Configuración de la app → Básica**, copia la **Clave secreta de la app**. koe la usa para
   comprobar que cada webhook viene de verdad de Meta. Todos los canales de esta app usan la misma.

## 2. El webhook (una vez por app)

1. En el panel de Kitsuden abre **koe → Webhook**. Copia la **Callback URL**
   (`https://<api>/api/koe/webhooks/meta`), escribe un **token de verificación** propio (cualquier
   texto largo y aleatorio) y guárdalo.
2. En la app de Meta, abre la configuración de webhooks de cada producto, pega la URL y el mismo
   token, y verifica. Meta llama a koe en ese momento; solo pasa si el token coincide.
3. Suscríbete a estos campos:

| Producto | Campos |
| --- | --- |
| Cuenta de WhatsApp Business | `messages`, `message_template_status_update`, `message_template_quality_update`, `phone_number_quality_update` |
| Messenger (página) | `messages`, `messaging_postbacks` |
| Instagram | `messages` |

## 3. WhatsApp

Necesitas cuatro valores:

| Campo en koe | De dónde sale |
| --- | --- |
| Phone number id | WhatsApp → Configuración de la API, debajo del número. **No** es el número de teléfono. |
| WhatsApp Business Account id | La misma pantalla. Las plantillas viven en esta cuenta. |
| Access token | Un token de **usuario del sistema** (abajo). El token temporal de esa pantalla vence en un día. |
| App secret | El paso 1. |

El token de usuario del sistema:

1. Configuración del negocio → **Usuarios → Usuarios del sistema** → agrega uno con rol
   **Administrador**.
2. **Asignar activos**: la app (control total) y la cuenta de WhatsApp (control total).
3. **Generar token** para la app, sin vencimiento, con los permisos `whatsapp_business_messaging` y
   `whatsapp_business_management`.

Después, en **koe → Channels → Connect channel** elige WhatsApp, pega los cuatro valores y usa
**Check connection** en el menú del canal. Plantillas: **koe → Templates → Sync from Meta**.

## 4. Messenger

1. En la configuración de Messenger de la app, agrega tu **página** de Facebook y genera su **token
   de acceso de la página** (permisos `pages_messaging` y `pages_manage_metadata`).
2. En koe conecta un canal **Messenger** con el **id de la página**, el token de la página y la
   clave secreta de la app.

## 5. Instagram

1. La cuenta de Instagram debe ser **profesional**, estar vinculada a una página de Facebook y
   permitir el acceso a los mensajes para herramientas conectadas (ajustes de la app de Instagram).
2. Usa el token de la página vinculada, con `instagram_basic` e `instagram_manage_messages` además.
3. En koe conecta un canal **Instagram** con el **id de la cuenta de Instagram**, ese token y la
   clave secreta de la app.

## 6. Antes de atender clientes reales

- Mientras la app esté en modo **desarrollo**, solo pueden escribirle personas con un rol en la app.
- Para hablar con cualquiera, Meta pide la **verificación del negocio** y, para Messenger e
  Instagram, la **revisión de la app** de los permisos de arriba (acceso avanzado). Luego pasa la
  app a **Activo**.
- WhatsApp: agrega un método de pago a la cuenta de WhatsApp. Meta cobra las plantillas y, desde el
  1 de octubre de 2026, también las respuestas libres que pasen de la cuota mensual gratuita de cada
  número. Mantén al día la tabla de precios de koe (`PUT /api/koe/config/pricing`, categorías
  `marketing`, `utility`, `authentication`, `service`) con la tarifa de Meta: koe no supone precios.

## Si no funciona

| Lo que ves | Causa habitual |
| --- | --- |
| Meta no verifica el webhook | El token de verificación no es el guardado en koe, o la API no es accesible por HTTPS. |
| 409 al conectar un canal | `KITSUDEN_SECRETS_KEY` no está definida en la API. |
| El canal muestra un error tras **Check connection** | El token venció o le falta un permiso, o el id es el número de teléfono en vez de su id. |
| Los mensajes llegan a Meta pero no a koe | Los campos del webhook no están suscritos, o la clave secreta del canal es de otra app. |
| Puedes responder pero no escribir primero | Fuera de la ventana de 24 horas, WhatsApp solo acepta una plantilla aprobada. |
