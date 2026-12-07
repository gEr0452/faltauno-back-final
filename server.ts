import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import { PrismaClient } from "@prisma/client";
import cors from "cors";
import bcrypt from "bcryptjs";
import multer from "multer";
import path from "path";
import fs from "fs";
import jwt from "jsonwebtoken";

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    Object.setPrototypeOf(this, HttpError.prototype);
  }
}

const partidoYaPaso = (fechaHora: Date | null) => fechaHora != null && fechaHora <= new Date();

const app = express();
const prisma = new PrismaClient();

// ---------- Sesión (JWT) ----------
// Al loguearse, el servidor firma un token con el id del usuario. El front lo manda en cada pedido
// en el header "Authorization: Bearer <token>" y el middleware requireSession lo verifica.
const JWT_SECRET = process.env.JWT_SECRET ?? "faltauno-secreto-de-desarrollo";
const DURACION_TOKEN = "7d";

// Le agrega a Request el campo usuarioId que completa requireSession
declare global {
  namespace Express {
    interface Request {
      usuarioId?: number;
    }
  }
}

const crearToken = (usuarioId: number) => jwt.sign({ usuarioId }, JWT_SECRET, { expiresIn: DURACION_TOKEN });

// Middleware: sin un token válido no se llega a la ruta (401).
// Si es válido, deja el id del usuario logueado en req.usuarioId: el back usa ese id, no el que mande el front.
function requireSession<P>(req: Request<P>, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Tenés que iniciar sesión" });
  }

  try {
    const datos = jwt.verify(header.slice("Bearer ".length), JWT_SECRET) as { usuarioId: number };
    req.usuarioId = datos.usuarioId;
    next();
  } catch {
    return res.status(401).json({ error: "La sesión venció o no es válida. Volvé a iniciar sesión" });
  }
}

// La URL dice de qué usuario son los datos (/usuario/:id) y el token dice quién sos: tienen que coincidir
function esElMismoUsuario(req: Request, res: Response): boolean {
  if (parseInt(String(req.params.id), 10) !== req.usuarioId) {
    res.status(403).json({ error: "No podés ver ni modificar datos de otro usuario" });
    return false;
  }
  return true;
}

app.use(cors({
  origin: ['http://localhost:8081', 'exp://192.168.1.3:8081'], // URLs de Expo
  credentials: true
}));
app.use(express.json());

// ---------- Imágenes ----------
// Las fotos se guardan como archivos en la carpeta "uploads" del servidor.
// En la base de datos solo queda la ruta (ej: "/uploads/usuario-3-1733440000000.jpg").
const CARPETA_UPLOADS = path.join(__dirname, "uploads");
fs.mkdirSync(CARPETA_UPLOADS, { recursive: true });

// Sirve los archivos: GET http://<ip>:3000/uploads/<archivo>
app.use("/uploads", express.static(CARPETA_UPLOADS));

const upload = multer({
  storage: multer.diskStorage({
    destination: CARPETA_UPLOADS,
    filename: (req, file, cb) => {
      const extension = path.extname(file.originalname).toLowerCase() || ".jpg";
      cb(null, `usuario-${req.params.id}-${Date.now()}${extension}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new HttpError(400, "El archivo tiene que ser una imagen"));
    }
  },
});

// ---------- Reseñas ----------
// Una reseña cuenta solo si el autor y el receptor siguen siendo participantes del partido
// (si alguien se dio de baja o lo sacaron, sus reseñas de ese partido no cuentan).
async function obtenerResenasValidas(receptorIds: number[]) {
  if (receptorIds.length === 0) return [];

  const todas = await prisma.resena.findMany({
    where: { receptorId: { in: receptorIds } },
    include: {
      autor: { select: { id: true, nombre: true, imagen: true } },
      partido: {
        select: {
          usuarioId: true,
          tarjeta: { select: { usuarios: { select: { id: true } } } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  return todas
    .filter((r) => {
      const participantes = new Set<number>([
        r.partido.usuarioId,
        ...(r.partido.tarjeta?.usuarios.map((u) => u.id) ?? []),
      ]);
      return participantes.has(r.autorId) && participantes.has(r.receptorId);
    })
    .map(({ partido, ...resena }) => resena);
}

// Promedio y cantidad de reseñas de varios usuarios a la vez: { [usuarioId]: { promedio, total } }
async function obtenerResumenResenas(usuarioIds: number[]) {
  const ids = [...new Set(usuarioIds)];
  const resenas = await obtenerResenasValidas(ids);

  const resumen: Record<number, { promedio: number; total: number }> = {};
  for (const id of ids) resumen[id] = { promedio: 0, total: 0 };

  for (const r of resenas) {
    const datos = (resumen[r.receptorId] ??= { promedio: 0, total: 0 });
    datos.promedio += r.calificacion; // primero se suma, abajo se divide
    datos.total += 1;
  }
  for (const datos of Object.values(resumen)) {
    if (datos.total > 0) datos.promedio = datos.promedio / datos.total;
  }
  return resumen;
}

// Borra del disco una imagen subida anteriormente (si era un archivo nuestro)
const borrarImagenAnterior = (ruta: string | null) => {
  if (!ruta || !ruta.startsWith("/uploads/")) return; // null o fotos viejas en base64
  fs.unlink(path.join(CARPETA_UPLOADS, path.basename(ruta)), () => {});
};

// Registrar nuevo usuario
app.post("/auth/register", async (req, res) => {
  try {
    const { nombre, correo, password } = req.body;

    // Validación de datos
    if (!nombre || !correo || !password) {
      return res.status(400).json({ error: "Todos los campos son obligatorios" });
    }

    if (password.length < 6) {
      return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres" });
    }

    // Validar formato de email
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(correo)) {
      return res.status(400).json({ error: "El formato del correo electrónico no es válido" });
    }

    // Verificar si el usuario ya existe
    const usuarioExistente = await prisma.usuario.findUnique({
      where: { correo },
    });

    if (usuarioExistente) {
      return res.status(409).json({ error: "El correo electrónico ya está registrado" });
    }

    // Hashear la contraseña
    const hashedPassword = await bcrypt.hash(password, 10);

    // Crear el usuario
    const nuevoUsuario = await prisma.usuario.create({
      data: {
        nombre,
        correo,
        password: hashedPassword,
      },
      select: {
        id: true,
        nombre: true,
        correo: true,
        diasDisponibles: true,
        horariosDisponibles: true,
        barriosPreferidos: true,
        imagen: true,
      },
    });

    res.status(201).json({
      mensaje: "Usuario registrado correctamente",
      usuario: nuevoUsuario,
      token: crearToken(nuevoUsuario.id),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al registrar usuario" });
  }
});

// Iniciar sesión
app.post("/auth/login", async (req, res) => {
  try {
    const { correo, password } = req.body;

    // Validación de datos
    if (!correo || !password) {
      return res.status(400).json({ error: "Correo y contraseña son obligatorios" });
    }

    // Buscar el usuario
    const usuario = await prisma.usuario.findUnique({
      where: { correo },
    });

    if (!usuario) {
      return res.status(401).json({ error: "Credenciales inválidas" });
    }

    // Verificar la contraseña
    const passwordValida = await bcrypt.compare(password, usuario.password);

    if (!passwordValida) {
      return res.status(401).json({ error: "Credenciales inválidas" });
    }

    // Retornar datos del usuario (sin la contraseña)
    res.json({
      mensaje: "Inicio de sesión exitoso",
      token: crearToken(usuario.id),
      usuario: {
        id: usuario.id,
        nombre: usuario.nombre,
        correo: usuario.correo,
        diasDisponibles: usuario.diasDisponibles,
        horariosDisponibles: usuario.horariosDisponibles,
        barriosPreferidos: usuario.barriosPreferidos,
        imagen: usuario.imagen,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al iniciar sesión" });
  }
});

// Crear un nuevo partido y su tarjeta asociada
app.post("/partidos", requireSession, async (req, res) => {
  try {
    console.log("📩 Datos recibidos en backend:", req.body);
    
    type PartidoRequestBody = {
      cancha: string;
      lugar: string;
      dia: string;
      hora: string;
      jugadoresFaltantes: string;
      usuarioId: string;
      imagen?: string;
      latitud?: number;
      longitud?: number;
      posicionFaltante?: string;
      fechaHora?: string;
    }

    const {
      cancha,
      lugar,
      dia,
      hora,
      jugadoresFaltantes,
      usuarioId,
      imagen,
      latitud,
      longitud,
      posicionFaltante,
      fechaHora,
    }: PartidoRequestBody = req.body;

    // La fecha y hora son obligatorias y no pueden estar en el pasado
    const fechaHoraPartido = fechaHora ? new Date(fechaHora) : null;
    if (!fechaHoraPartido || isNaN(fechaHoraPartido.getTime())) {
      return res.status(400).json({ error: "Falta la fecha y hora del partido" });
    }
    if (fechaHoraPartido <= new Date()) {
      return res.status(400).json({ error: "No podés crear un partido en una fecha u hora que ya pasó" });
    }

    // Crear el partido
    const partido = await prisma.partido.create({
      data: {
        cancha,
        lugar,
        dia,
        hora,
        jugadoresFaltantes: parseInt(jugadoresFaltantes),
        usuario: { connect: { id: req.usuarioId! } }, // el creador es el usuario del token
        latitud: latitud ?? null,
        longitud: longitud ?? null,
        posicionFaltante: posicionFaltante || null,
        fechaHora: fechaHoraPartido,
      },
    });

    // Crear su tarjeta asociada automáticamente CON LA IMAGEN
    const tarjeta = await prisma.tarjeta.create({
      data: { 
        partido: { connect: { id: partido.id } },
        imagen: imagen || null 
      },
    });

    res.json({ mensaje: "Partido y tarjeta creados correctamente", partido, tarjeta });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al crear el partido" });
  }
});

// Obtener todos los partidos
app.get("/partidos", requireSession, async (req, res) => {
  try {
    const partidos = await prisma.partido.findMany({
      include: {
        usuario: true,
        tarjeta: { include: { usuarios: true } },
      },
      orderBy: { fechaHora: "desc" },
    });
    res.json(partidos);
  } catch (err) {
    res.status(500).json({ error: "Error al obtener partidos" });
  }
});

// Franjas horarias para el filtro "horario" (aproximado, hora es texto libre "HH:MM")
const FRANJAS_HORARIAS: Record<string, string[]> = {
  manana: ["06", "07", "08", "09", "10", "11"],
  tarde: ["12", "13", "14", "15", "16", "17", "18"],
  noche: ["19", "20", "21", "22", "23", "00", "01", "02", "03", "04", "05"],
};

// Obtener todas las tarjetas con su partido y usuarios inscritos
app.get("/tarjetas", requireSession, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const pageSize = Math.max(1, parseInt(req.query.limit as string) || 10);
    const { lugar, posicion, horario } = req.query;
    const prefijosHorario = horario ? FRANJAS_HORARIAS[String(horario)] : undefined;

    
    const posiciones = posicion
      ? String(posicion).split(",").map((p) => p.trim()).filter(Boolean)
      : [];

    const condiciones: any[] = [];
    if (posiciones.length > 0) {
      condiciones.push({ OR: posiciones.map((p) => ({ posicionFaltante: { contains: p } })) });
    }
    if (prefijosHorario) {
      condiciones.push({ OR: prefijosHorario.map((prefijo) => ({ hora: { startsWith: prefijo } })) });
    }

    const where: any = {
      partido: {
        // Solo partidos que todavía no se jugaron
        fechaHora: { gt: new Date() },
        ...(lugar ? { lugar: { contains: String(lugar) } } : {}),
        ...(condiciones.length > 0 ? { AND: condiciones } : {}),
      },
    };

    const [tarjetas, total] = await Promise.all([
      prisma.tarjeta.findMany({
        where,
        include: {
          partido: {
            include: {
              usuario: true
            }
          },
          usuarios: true
        },
        // El partido más próximo primero
        orderBy: { partido: { fechaHora: "asc" } },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.tarjeta.count({ where }),
    ]);

    // Calificación de los creadores de los partidos de esta página
    const resumenCreadores = await obtenerResumenResenas(tarjetas.map((t) => t.partido.usuarioId));

    const tarjetasFormateadas = tarjetas.map((tarjeta) => ({
      id: tarjeta.id,
      nombre: tarjeta.partido.cancha,
      direccion: tarjeta.partido.lugar,
      jugadores: tarjeta.partido.jugadoresFaltantes,
      fecha: `${tarjeta.partido.dia} ${tarjeta.partido.hora}`,
      image: tarjeta.imagen,
      usuario: tarjeta.partido.usuario.nombre,
      usuarioId: tarjeta.partido.usuarioId,
      usuarioImagen: tarjeta.partido.usuario.imagen,
      usuarioPromedio: resumenCreadores[tarjeta.partido.usuarioId]?.promedio ?? 0,
      usuarioTotalResenas: resumenCreadores[tarjeta.partido.usuarioId]?.total ?? 0,
      latitud: tarjeta.partido.latitud,
      longitud: tarjeta.partido.longitud,
      posicionFaltante: tarjeta.partido.posicionFaltante,
      fechaHora: tarjeta.partido.fechaHora,
      inscritos: tarjeta.usuarios.map((u) => ({
        id: u.id,
        nombre: u.nombre,
      })),
    }));

    res.json({ items: tarjetasFormateadas, total, page, pageSize });
  } catch (err) {
    console.error("Error al obtener tarjetas:", err);
    res.status(500).json({ error: "Error al obtener tarjetas" });
  }
});


// Inscribir usuario en una tarjeta
app.post("/tarjetas/:id/inscribir", requireSession, async (req, res) => {
  try {
    const { id } = req.params;

    const tarjetaId = parseInt(id, 10);
    const usuarioIdNumber = req.usuarioId!; // se inscribe el usuario del token

    if (isNaN(tarjetaId) || isNaN(usuarioIdNumber)) {
      throw new HttpError(400, "Identificadores inválidos para tarjeta o usuario");
    }

    const tarjetaActualizada = await prisma.$transaction(async (tx) => {
      const tarjeta = await tx.tarjeta.findUnique({
        where: { id: tarjetaId },
        include: { usuarios: true, partido: true },
      });

      if (!tarjeta) {
        throw new HttpError(404, "Tarjeta no encontrada");
      }

      // Verificar que el usuario no sea el creador del partido
      if (tarjeta.partido.usuarioId === usuarioIdNumber) {
        throw new HttpError(403, "No puedes inscribirte a un partido que tú creaste");
      }

      if (partidoYaPaso(tarjeta.partido.fechaHora)) {
        throw new HttpError(403, "No podés inscribirte a un partido que ya se jugó");
      }

      const yaInscripto = tarjeta.usuarios.some((usuario) => usuario.id === usuarioIdNumber);
      if (yaInscripto) {
        throw new HttpError(409, "El usuario ya está inscrito en este partido");
      }

      if (tarjeta.partido.jugadoresFaltantes <= 0) {
        throw new HttpError(409, "No hay cupos disponibles para este partido");
      }

      await tx.partido.update({
        where: { id: tarjeta.partidoId },
        data: { jugadoresFaltantes: { decrement: 1 } },
      });

      return tx.tarjeta.update({
        where: { id: tarjetaId },
        data: {
          usuarios: { connect: { id: usuarioIdNumber } },
        },
        include: { usuarios: true, partido: true },
      });
    });

    res.json(tarjetaActualizada);
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error(err);
    res.status(500).json({ error: "Error al inscribir usuario en tarjeta" });
  }
});

// Dar de baja a un usuario de una tarjeta
app.post("/tarjetas/:id/desinscribir", requireSession, async (req, res) => {
  try {
    const { id } = req.params;
    // usuarioId: a quién se da de baja (uno mismo, o el creador sacando a un jugador)
    const { usuarioId } = req.body;

    const tarjetaId = parseInt(id, 10);
    const usuarioIdNumber = parseInt(usuarioId, 10);

    if (isNaN(tarjetaId) || isNaN(usuarioIdNumber)) {
      throw new HttpError(400, "Identificadores inválidos para tarjeta o usuario");
    }

    const tarjetaActualizada = await prisma.$transaction(async (tx) => {
      const tarjeta = await tx.tarjeta.findUnique({
        where: { id: tarjetaId },
        include: { usuarios: true, partido: true },
      });

      if (!tarjeta) {
        throw new HttpError(404, "Tarjeta no encontrada");
      }

      const estaInscripto = tarjeta.usuarios.some((usuario) => usuario.id === usuarioIdNumber);
      if (!estaInscripto) {
        throw new HttpError(409, "El usuario no está inscrito en este partido");
      }

      // Quién pide la baja lo dice el token, no el body
      const solicitanteIdNumber = req.usuarioId!;
      const esCreador = solicitanteIdNumber === tarjeta.partido.usuarioId;

      // Solo el creador del partido puede dar de baja a otro jugador
      if (usuarioIdNumber !== solicitanteIdNumber && !esCreador) {
        throw new HttpError(403, "Solo el creador del partido puede dar de baja a otro jugador");
      }

      if (partidoYaPaso(tarjeta.partido.fechaHora) && !esCreador) {
        throw new HttpError(403, "No podés darte de baja de un partido que ya se jugó");
      }

      await tx.resena.deleteMany({
        where: {
          partidoId: tarjeta.partidoId,
          OR: [{ autorId: usuarioIdNumber }, { receptorId: usuarioIdNumber }],
        },
      });

      await tx.tarjeta.update({
        where: { id: tarjetaId },
        data: {
          usuarios: { disconnect: { id: usuarioIdNumber } },
        },
      });

      await tx.partido.update({
        where: { id: tarjeta.partidoId },
        data: { jugadoresFaltantes: { increment: 1 } },
      });

      const tarjetaFinal = await tx.tarjeta.findUnique({
        where: { id: tarjetaId },
        include: { usuarios: true, partido: true },
      });

      if (!tarjetaFinal) {
        throw new HttpError(500, "Error al actualizar la tarjeta");
      }

      return tarjetaFinal;
    });

    res.json(tarjetaActualizada);
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error(err);
    res.status(500).json({ error: "Error al dar de baja al usuario en la tarjeta" });
  }
});

// Obtener usuarios inscritos en una tarjeta
app.get("/tarjetas/:id/inscritos", requireSession, async (req, res) => {
  try {
    const { id } = req.params;
    const tarjeta = await prisma.tarjeta.findUnique({
      where: { id: parseInt(id) },
      include: {
        usuarios: {
          select: {
            id: true,
            nombre: true,
            correo: true,
            imagen: true,
          },
        },
      },
    });

    if (!tarjeta) return res.status(404).json({ error: "Tarjeta no encontrada" });

    // Calificación de cada inscripto (para que el creador sepa a quién tiene en el partido)
    const resumen = await obtenerResumenResenas(tarjeta.usuarios.map((u) => u.id));

    const usuariosInscritos = tarjeta.usuarios.map((usuario) => ({
      id: usuario.id,
      nombre: usuario.nombre,
      correo: usuario.correo,
      imagen: usuario.imagen,
      promedio: resumen[usuario.id]?.promedio ?? 0,
      totalResenas: resumen[usuario.id]?.total ?? 0,
    }));
    
    res.json(usuariosInscritos);
  } catch (err) {
    console.error("Error al obtener inscritos:", err);
    res.status(500).json({ error: "Error al obtener inscritos" });
  }
});

app.get("/usuario/:id", requireSession, async (req, res) => {
  try {
    if (!esElMismoUsuario(req, res)) return;

    const usuario = await prisma.usuario.findUnique({
      where: { id: parseInt(req.params.id) },
      select: {
        id: true,
        nombre: true,
        correo: true,
        diasDisponibles: true,
        horariosDisponibles: true,
        barriosPreferidos: true,
        imagen: true,
      },
    });

    if (!usuario) return res.status(404).json({ error: "Usuario no encontrado" });
    res.json(usuario);
  } catch (err) {
    res.status(500).json({ error: "Error al obtener usuario" });
  }
});

// Actualizar preferencias
app.put("/usuario/:id/preferencias", requireSession, async (req, res) => {
  try {
    if (!esElMismoUsuario(req, res)) return;

    const { diasDisponibles, horariosDisponibles, barriosPreferidos } = req.body;

    const usuario = await prisma.usuario.update({
      where: { id: parseInt(req.params.id) },
      data: { diasDisponibles, horariosDisponibles, barriosPreferidos },
      select: {
        id: true,
        nombre: true,
        correo: true,
        diasDisponibles: true,
        horariosDisponibles: true,
        barriosPreferidos: true,
        imagen: true,
      },
    });

    res.json(usuario);
  } catch (err) {
    res.status(500).json({ error: "Error al actualizar preferencias" });
  }
});

// Actualizar foto de perfil: recibe el archivo (multipart/form-data, campo "imagen")
app.put("/usuario/:id/imagen", requireSession, (req, res) => {
  if (!esElMismoUsuario(req, res)) return; // se chequea antes de guardar el archivo

  upload.single("imagen")(req, res, async (errorSubida: any) => {
    try {
      if (errorSubida) {
        if (errorSubida instanceof HttpError) throw errorSubida;
        if (errorSubida.code === "LIMIT_FILE_SIZE") throw new HttpError(400, "La imagen no puede pesar más de 5 MB");
        throw errorSubida;
      }

      if (!req.file) {
        throw new HttpError(400, "No se recibió ninguna imagen");
      }

      const usuarioId = parseInt(req.params.id, 10);
      const anterior = await prisma.usuario.findUnique({
        where: { id: usuarioId },
        select: { imagen: true },
      });

      if (!anterior) {
        fs.unlink(req.file.path, () => {}); // no dejar el archivo huérfano
        throw new HttpError(404, "Usuario no encontrado");
      }

      const usuario = await prisma.usuario.update({
        where: { id: usuarioId },
        data: { imagen: `/uploads/${req.file.filename}` },
        select: {
          id: true,
          nombre: true,
          correo: true,
          diasDisponibles: true,
          horariosDisponibles: true,
          barriosPreferidos: true,
          imagen: true,
        },
      });

      borrarImagenAnterior(anterior.imagen);
      res.json(usuario);
    } catch (err) {
      if (err instanceof HttpError) {
        return res.status(err.status).json({ error: err.message });
      }
      console.error(err);
      res.status(500).json({ error: "Error al actualizar la foto de perfil" });
    }
  });
});

// Obtener partidos creados por el usuario
app.get("/usuario/:id/partidos", requireSession, async (req, res) => {
  try {
    if (!esElMismoUsuario(req, res)) return;

    const partidos = await prisma.partido.findMany({
      where: { usuarioId: parseInt(req.params.id) },
      include: {
        tarjeta: {
          include: {
            usuarios: {
              select: {
                id: true,
                nombre: true,
                imagen: true,
              },
            },
          },
        },
      },
      orderBy: { fechaHora: "desc" },
    });
    res.json(partidos);
  } catch (err) {
    console.error("Error al obtener partidos:", err);
    res.status(500).json({ error: "Error al obtener partidos" });
  }
});

// Eliminar un partido y su tarjeta asociada
app.delete("/partidos/:id", requireSession, async (req, res) => {
  try {
    const partidoId = parseInt(req.params.id, 10);

    if (isNaN(partidoId)) {
      return res.status(400).json({ error: "ID de partido inválido" });
    }

    await prisma.$transaction(async (tx) => {
      const partido = await tx.partido.findUnique({
        where: { id: partidoId },
        include: { tarjeta: true },
      });

      if (!partido) {
        throw new HttpError(404, "Partido no encontrado");
      }

      if (partido.usuarioId !== req.usuarioId) {
        throw new HttpError(403, "Solo el creador puede eliminar el partido");
      }

      if (partido.tarjeta) {
        await tx.tarjeta.delete({
          where: { id: partido.tarjeta.id },
        });
      }

      await tx.resena.deleteMany({ where: { partidoId } });

      await tx.partido.delete({
        where: { id: partidoId },
      });
    });

    res.json({ mensaje: "Partido eliminado correctamente" });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error(err);
    res.status(500).json({ error: "Error al eliminar el partido" });
  }
});

// Obtener tarjetas donde el usuario está inscrito
app.get("/usuario/:id/tarjetas-inscritas", requireSession, async (req, res) => {
  try {
    if (!esElMismoUsuario(req, res)) return;

    const usuario = await prisma.usuario.findUnique({
      where: { id: parseInt(req.params.id) },
      include: {
        tarjetasInscritas: { include: { partido: { include: { usuario: true } } } },
      },
    });

    if (!usuario) return res.status(404).json({ error: "Usuario no encontrado" });

    const tarjetas = usuario.tarjetasInscritas.map((t) => ({
      id: t.id,
      partidoId: t.partidoId,
      cancha: t.partido.cancha,
      lugar: t.partido.lugar,
      dia: t.partido.dia,
      hora: t.partido.hora,
      jugadoresFaltantes: t.partido.jugadoresFaltantes,
      usuario: t.partido.usuario.nombre,
      usuarioId: t.partido.usuarioId,
      fechaHora: t.partido.fechaHora,
      posicionFaltante: t.partido.posicionFaltante,
    }));

    res.json(tarjetas);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al obtener tarjetas inscritas" });
  }
});

// Crear una reseña de un jugador sobre otro, luego de un partido pasado
app.post("/resenas", requireSession, async (req, res) => {
  try {
    const { receptorId, partidoId, calificacion, comentario } = req.body;

    const autorIdNum = req.usuarioId!; // el autor es el usuario del token
    const receptorIdNum = parseInt(receptorId, 10);
    const partidoIdNum = parseInt(partidoId, 10);
    const calificacionNum = parseInt(calificacion, 10);

    if (isNaN(autorIdNum) || isNaN(receptorIdNum) || isNaN(partidoIdNum)) {
      throw new HttpError(400, "Identificadores inválidos");
    }

    if (autorIdNum === receptorIdNum) {
      throw new HttpError(400, "No podés calificarte a vos mismo");
    }

    if (isNaN(calificacionNum) || calificacionNum < 1 || calificacionNum > 5) {
      throw new HttpError(400, "La calificación debe ser un número entre 1 y 5");
    }

    // El comentario es opcional: se guarda sin espacios de más y con un máximo de 200 caracteres
    const comentarioLimpio = typeof comentario === "string" ? comentario.trim() : "";
    if (comentarioLimpio.length > 200) {
      throw new HttpError(400, "El comentario no puede superar los 200 caracteres");
    }

    const partido = await prisma.partido.findUnique({
      where: { id: partidoIdNum },
      include: { tarjeta: { include: { usuarios: true } } },
    });

    if (!partido) {
      throw new HttpError(404, "Partido no encontrado");
    }

    if (!partido.fechaHora || partido.fechaHora > new Date()) {
      throw new HttpError(403, "Solo se pueden calificar partidos que ya sucedieron");
    }

    const participantes = new Set<number>([
      partido.usuarioId,
      ...(partido.tarjeta?.usuarios.map((u) => u.id) ?? []),
    ]);

    if (!participantes.has(autorIdNum) || !participantes.has(receptorIdNum)) {
      throw new HttpError(403, "Ambos usuarios deben haber participado de este partido");
    }

    const resena = await prisma.resena.create({
      data: {
        calificacion: calificacionNum,
        comentario: comentarioLimpio || null,
        autor: { connect: { id: autorIdNum } },
        receptor: { connect: { id: receptorIdNum } },
        partido: { connect: { id: partidoIdNum } },
      },
    });

    res.status(201).json(resena);
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    if ((err as any)?.code === "P2002") {
      return res.status(409).json({ error: "Ya calificaste a este usuario para este partido" });
    }
    console.error(err);
    res.status(500).json({ error: "Error al crear la reseña" });
  }
});

// Obtener las reseñas recibidas por un usuario y su promedio
app.get("/usuario/:id/resenas", requireSession, async (req, res) => {
  try {
    const receptorId = parseInt(req.params.id);

    const resenas = await obtenerResenasValidas([receptorId]);

    const total = resenas.length;
    const promedio = total > 0 ? resenas.reduce((suma, r) => suma + r.calificacion, 0) / total : 0;

    res.json({ resenas, promedio, total });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al obtener las reseñas" });
  }
});

app.listen(3000, () => console.log("Servidor corriendo en http://localhost:3000"));