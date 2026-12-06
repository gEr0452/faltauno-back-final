# FaltaUno — Backend

API REST en Node.js + Express + Prisma (SQLite) para la app FaltaUno (organización de partidos de fútbol amateur).

## Requisitos

- Node.js 20 o superior
- npm

## Instalación

```bash
npm install
```

## Variables de entorno

El archivo `.env` ya está incluido en el repositorio con los valores necesarios para correr localmente:

```
DATABASE_URL="file:./prisma/dev.db"
PORT=3000
```

No hace falta crear ni modificar nada para levantar el proyecto tal cual está.

## Correr el servidor

```bash
npm run dev
```

Levanta el servidor en `http://localhost:3000` con recarga automática ante cambios (`ts-node-dev`). Antes de arrancar ejecuta `prisma generate` automáticamente.

`npm start` hace lo mismo pero sin recarga automática.

## Base de datos

Usa SQLite a través de Prisma. La base de datos y las migraciones ya están incluidas en el repo, con datos de prueba (no hace falta correr ningún seed).

- Schema: `prisma/schema.prisma`
- Migraciones: `prisma/migrations/`
- Archivo de la base: `prisma/prisma/dev.db` (la ruta de `DATABASE_URL` es relativa a la carpeta del schema, por eso queda dentro de `prisma/prisma/`).

Modelos principales:

| Modelo | Descripción |
|---|---|
| `Usuario` | Datos del jugador, contraseña hasheada, preferencias y ruta de la foto de perfil |
| `Partido` | Cancha, lugar (con latitud/longitud), fecha y hora, jugadores y posiciones que faltan |
| `Tarjeta` | Publicación del partido (1:1 con `Partido`) y relación N:M con los usuarios inscriptos |
| `Resena` | Calificación de 1 a 5 de un jugador a otro en un partido. Única por (autor, receptor, partido) |

Si hay que regenerar el cliente de Prisma o aplicar migraciones pendientes:

```bash
npx prisma generate
npx prisma migrate deploy
```

> `npx prisma migrate dev` (y `npm run prisma:migrate`) solo para crear migraciones nuevas: si detecta diferencias puede ofrecer **borrar la base** para recrearla.

## Imágenes

Las fotos de perfil **no se guardan en la base de datos**. Se suben como archivo (`multipart/form-data`) y se guardan con **multer** en la carpeta `uploads/`. En la base solo queda la ruta relativa, por ejemplo `/uploads/usuario-3-1733440000000.jpg`.

- El servidor sirve los archivos en `http://<ip>:3000/uploads/<archivo>`.
- La carpeta `uploads/` se crea sola al levantar el servidor.
- Solo se aceptan imágenes de hasta 5 MB. Al cambiar la foto se borra el archivo anterior.
- La carpeta está versionada junto con `dev.db` para que las rutas de la base apunten a archivos que existen.

## Endpoints

| Método | Ruta | Descripción |
|---|---|---|
| POST | `/auth/register` | Registro de usuario |
| POST | `/auth/login` | Inicio de sesión |
| POST | `/partidos` | Crear un partido (y su tarjeta) |
| GET | `/partidos` | Listar todos los partidos |
| DELETE | `/partidos/:id` | Eliminar un partido (con su tarjeta y reseñas) |
| GET | `/tarjetas` | Buscar partidos: paginado y filtros (ver abajo) |
| POST | `/tarjetas/:id/inscribir` | Inscribirse a un partido |
| POST | `/tarjetas/:id/desinscribir` | Darse de baja o que el creador dé de baja a un jugador |
| GET | `/tarjetas/:id/inscritos` | Inscriptos de un partido, con su calificación |
| GET | `/usuario/:id` | Datos de un usuario |
| PUT | `/usuario/:id/preferencias` | Actualizar preferencias |
| PUT | `/usuario/:id/imagen` | Subir foto de perfil (campo `imagen`, multipart) |
| GET | `/usuario/:id/partidos` | Partidos creados por el usuario |
| GET | `/usuario/:id/tarjetas-inscritas` | Partidos en los que el usuario está inscripto |
| POST | `/resenas` | Calificar a un jugador después de un partido |
| GET | `/usuario/:id/resenas` | Reseñas recibidas, promedio y total |

### Búsqueda de partidos (`GET /tarjetas`)

Parámetros opcionales por query string:

| Parámetro | Ejemplo | Descripción |
|---|---|---|
| `page` | `1` | Página (por defecto 1) |
| `limit` | `10` | Resultados por página (por defecto 10) |
| `lugar` | `palermo` | Texto contenido en el lugar |
| `posicion` | `arquero,defensor` | Una o varias posiciones separadas por coma |
| `horario` | `manana` / `tarde` / `noche` | Franja horaria |

Devuelve `{ items, total, page, pageSize }`. Solo incluye partidos que todavía no se jugaron, ordenados del más próximo al más lejano.

## Reglas de negocio

- **Fechas:** no se puede crear un partido con fecha y hora pasadas, ni inscribirse a uno que ya se jugó.
- **Bajas:** un jugador no puede darse de baja de un partido ya jugado. El creador sí puede sacar a alguien después del partido (por ejemplo, si no se presentó).
- **Reseñas:** solo después del partido, entre participantes, sin autocalificarse y una vez por persona y partido.
- **Reseñas y bajas:** si alguien sale de un partido, se borran las reseñas que escribió y recibió en ese partido. El promedio solo cuenta reseñas donde autor y receptor siguen siendo participantes.

## Librerías externas relevantes

- **express**: servidor HTTP / API REST.
- **prisma** + **@prisma/client**: ORM sobre SQLite.
- **multer**: subida de imágenes.
- **bcryptjs**: hashing de contraseñas.
- **cors**: habilita que el frontend (Expo) consuma la API.

## Notas para correr junto al frontend

- El frontend (`faltauno-final`) apunta a este backend a través de `API_URL`, que se detecta automáticamente según la IP con la que se levanta el servidor de Expo. No hace falta configurar nada manualmente en un dispositivo nuevo: solo tener el backend corriendo (`npm run dev`) y el celular/emulador en la misma red que la computadora.
- El frontend usa Expo SDK 54: en el celular hace falta la versión de Expo Go compatible con SDK 54.
- Si el backend estaba corriendo y se edita `prisma/schema.prisma`, hay que detenerlo antes de correr `npx prisma generate` (en Windows el archivo del motor de Prisma queda bloqueado mientras el proceso está activo).