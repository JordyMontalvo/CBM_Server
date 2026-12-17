import db from "../../../components/db";
import lib from "../../../components/lib";
import { connectToDatabase } from '../../../lib/mongodb';
import { updateTotalPointsCascade } from '../../../components/lib'
import { dateRangeQuery } from '../../../lib/dateRange'
import { moveStock } from "../../../lib/officeStock"

const URL = process.env.DB_URL; // Asegúrate de que esta variable esté definida correctamente
const name = process.env.DB_NAME;

const {
  Activation,
  User,
  Tree,
  Token,
  Office,
  Transaction,
  Plan,
  Affiliation,
} = db;
const { error, success, midd, ids, map, model, rand } = lib;

// Definir `qq` como un objeto de consulta
const qq = {}; // Puedes ajustar esto según tus necesidades

// valid filters
// const q = { all: {}, pending: { status: 'pending'} }

// models
const A = [
  "id",
  "date",
  "products",
  "price",
  "points",
  "voucher",
  "status",
  "amounts",
  "office",
  "delivered",
  "closed",
  "pay_method",
  "bank",
  "voucher_date",
  "voucher_number",
  "voucher2",
  "voucher_number2",
];
const U = ["name", "lastName", "dni", "phone"];

let tree = null;

function find(id, i) {
  // i: branch
  const node = tree.find((e) => e.id == id);

  if (node.childs[i] == null) return id;

  return find(node.childs[i], i);
}

function is_upgrade(user, plans, total) {
  const i = plans.findIndex((p) => p.id == user.plan);
  if (i === -1) return -1;
  const plan = plans[i];

  let j = -1;

  for (var x = i + 1; x < plans.length; x++) {
    if (plans[x].id === 'gold') continue;
    if (plan.amount + total >= plans[x].amount) j = x;
  }

  return j;
}

export default async (req, res) => {
  // CORS headers directos
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  // Manejar preflight requests
  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }


  await midd(req, res);

  if (req.method === "GET") {
    const { filter, page = 1, limit = 100, search, startDate, endDate } = req.query;
    console.log("Received request with page:", page, "limit:", limit, "startDate:", startDate, "endDate:", endDate);
    const q = { all: {}, pending: { status: "pending" } };
    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);

    if (!(filter in q)) return res.json(lib.error("invalid filter"));

    // Construir un objeto de búsqueda
    let userSearchQuery = {};
    if (search) {
      const searchLower = search.toLowerCase().trim();
      const searchTerms = searchLower.split(/\s+/); // Dividir por espacios
      
      // Si hay múltiples términos (nombre completo), buscar combinaciones
      if (searchTerms.length > 1) {
        const firstTerm = searchTerms[0];
        const secondTerm = searchTerms.slice(1).join(' '); // Unir el resto como apellido
        const fullSearch = searchLower; // Búsqueda completa
        
        userSearchQuery = {
          $or: [
            // Nombre completo: nombre contiene primera parte Y apellido contiene segunda parte
            {
              $and: [
                { name: { $regex: firstTerm, $options: "i" } },
                { lastName: { $regex: secondTerm, $options: "i" } }
              ]
            },
            // Nombre completo invertido: apellido contiene primera parte Y nombre contiene segunda parte
            {
              $and: [
                { lastName: { $regex: firstTerm, $options: "i" } },
                { name: { $regex: secondTerm, $options: "i" } }
              ]
            },
            // También buscar el término completo en nombre o apellido (por si acaso)
            { name: { $regex: fullSearch, $options: "i" } },
            { lastName: { $regex: fullSearch, $options: "i" } },
            // Búsquedas individuales por otros campos
            { dni: { $regex: fullSearch, $options: "i" } },
            { phone: { $regex: fullSearch, $options: "i" } },
          ],
        };
      } else {
        // Búsqueda simple (un solo término)
        userSearchQuery = {
          $or: [
            { name: { $regex: searchLower, $options: "i" } },
            { lastName: { $regex: searchLower, $options: "i" } },
            { dni: { $regex: searchLower, $options: "i" } },
            { phone: { $regex: searchLower, $options: "i" } },
          ],
        };
      }
    }

    const skip = (pageNum - 1) * limitNum;
    
    // Validar que el skip no sea demasiado grande (límite de MongoDB)
    const MAX_SKIP = 50000; // 50,000 documentos como límite más seguro
    if (skip > MAX_SKIP) {
      return res.json(lib.error("Página demasiado alta. Use la búsqueda para encontrar resultados específicos."));
    }
    
    // Para páginas muy altas, sugerir usar búsqueda
    if (pageNum > 50) { // Con 100 por página, 50 páginas = 5,000 registros
      return res.json(lib.error("Página demasiado alta. Use la búsqueda para encontrar resultados específicos."));
    }
    
    console.log(
      "Calculated skip:",
      skip,
      "using pageNum:",
      pageNum,
      "and limitNum:",
      limitNum
    );

          try {
        
        const { db, client } = await connectToDatabase();
        
        
        // Crear índice compuesto para mejorar el rendimiento del ordenamiento
        try {
          await db.collection("activations").createIndex(
            { status: 1, date: -1 },
            { background: true }
          );
        } catch (indexError) {
          console.log("Index might already exist:", indexError.message);
        }

      // Buscar usuarios que coincidan con el query de búsqueda
      let userIds = [];
      if (search) {
        const users = await db
          .collection("users")
          .find(userSearchQuery)
          .project({ id: 1 }) // Solo obtener el ID para reducir memoria
          .toArray();
        userIds = users.map((user) => user.id); // Obtener los IDs de los usuarios que coinciden
      }

      // Construir la consulta final combinando filtros
      // Con búsqueda se filtra siempre por los usuarios encontrados: si no hay
      // ninguno, no debe salir nada (antes se mostraban todas las activaciones).
      let finalQuery = {
        ...q[filter], // Aplicar el filtro de estado (pending, all, etc.)
        ...(search && { userId: { $in: userIds } }),
      };

      // Añadir filtro de fechas si se proporcionan
      const dateFilter = dateRangeQuery(startDate, endDate);
      if (dateFilter) finalQuery.date = dateFilter;

      // Optimizar la consulta para reducir uso de memoria
      // Primero contar el total sin ordenar
      const totalActivations = await db
        .collection("activations")
        .countDocuments(finalQuery);

      // Luego obtener solo los campos necesarios para la paginación
      const activationsCursor = db
        .collection("activations")
        .find(finalQuery, {
          projection: {
            id: 1,
            date: 1,
            userId: 1,
            products: 1,
            price: 1,
            points: 1,
            voucher: 1,
            status: 1,
            amounts: 1,
            office: 1,
            delivered: 1,
            closed: 1,
            pay_method: 1,
            bank: 1,
            voucher_date: 1,
            voucher_number: 1,
            voucher2: 1,
            voucher_number2: 1
          }
        })
        .sort({ date: -1 })
        .skip(skip)
        .limit(limitNum)
        .allowDiskUse(true); // Permitir uso de disco para ordenamiento

      const activations = await activationsCursor.toArray();

      // Totales de TODO lo filtrado (no solo de esta página). Precio y puntos
      // pueden venir como texto o faltar: se convierten y lo inválido cuenta 0.
      const num = (field) => ({
        $convert: { input: field, to: "double", onError: 0, onNull: 0 },
      });
      const [sums] = await db
        .collection("activations")
        .aggregate([
          { $match: finalQuery },
          {
            $group: {
              _id: null,
              price: { $sum: num("$price") },
              points: { $sum: num("$points") },
              approvedPrice: {
                $sum: { $cond: [{ $eq: ["$status", "approved"] }, num("$price"), 0] },
              },
              approvedPoints: {
                $sum: { $cond: [{ $eq: ["$status", "approved"] }, num("$points"), 0] },
              },
            },
          },
        ])
        .toArray();
      const round2 = (v) => Math.round((v || 0) * 100) / 100;
      const totals = {
        price: round2(sums && sums.price),
        points: round2(sums && sums.points),
        approvedPrice: round2(sums && sums.approvedPrice),
        approvedPoints: round2(sums && sums.approvedPoints),
      };

      console.log("Type of page:", typeof page, "Value:", page);
      console.log("Type of limit:", typeof limit, "Value:", limit);
      console.log("Skip value:", skip);
      console.log("Total activations found:", totalActivations);
      console.log("Total pages calculated:", Math.ceil(totalActivations / limitNum));
      

      // Obtener usuarios relacionados con las activaciones
      console.log("Activations found:", activations.length);
      console.log("Sample activation:", activations[0]);
      
      let relatedUsers = [];
      if (activations.length > 0) {
        try {
          const userIds = lib.ids(activations);
          console.log("User IDs to fetch:", userIds.length);
          relatedUsers = await User.find({ id: { $in: userIds } });
          relatedUsers = lib.map(relatedUsers);
          console.log("Related users found:", relatedUsers.size);
        } catch (userError) {
          console.error("Error fetching related users:", userError);
          relatedUsers = new Map(); // Fallback a un Map vacío
        }
      }

      const enrichedActivations = activations.map((a) => {
        try {
          let u = relatedUsers.get(a.userId) || {};
          a = lib.model(a, A);
          u = lib.model(u, U);
          return { ...a, ...u };
        } catch (mapError) {
          console.error("Error mapping activation:", mapError, a);
          return lib.model(a, A); // Retornar solo la activación sin usuario
        }
      });

      return res.json(
        lib.success({
          activations: enrichedActivations,
          total: totalActivations,
          totals,
          totalPages: Math.ceil(totalActivations / limitNum),
          currentPage: pageNum,
        })
      );
    } catch (error) {
      console.error("Database connection error:", error);
      console.error("Error details:", {
        message: error.message,
        stack: error.stack,
        page: pageNum,
        limit: limitNum,
        skip: skip
      });
      
      // Manejar errores específicos de MongoDB
      if (error.message.includes("Sort exceeded memory limit")) {
        return res.status(500).json(lib.error("La consulta es demasiado grande. Use la búsqueda para encontrar resultados específicos."));
      }
      
      if (error.message.includes("allowDiskUse")) {
        return res.status(500).json(lib.error("Error de ordenamiento. Intente con una búsqueda más específica."));
      }
      
      return res.status(500).json(lib.error("Error de base de datos: " + error.message));
    }
  }

  if (req.method == "POST") {
    const { id, action, voucher } = req.body;

    let activation = await Activation.findOne({ id });

    if (!activation) return res.json(error("activation not exist"));

    if (action == "updateVoucher") {
      console.log("updateVoucher ...");
      console.log({ id, voucher });
      await Activation.update({ id }, { voucher });
      return res.json(success());
    }

    if (action == "approve" || action == "reject") {
      if (activation.status == "approved")
        return res.json(error("already approved"));
      if (activation.status == "rejected")
        return res.json(error("already rejected"));
    }

    if (action == "approve") {
      console.log("1");
      // Filtrar productos antes de actualizar la activación
      if (Array.isArray(activation.products)) {
        activation.products = activation.products.filter(p => p.total > 0);
        await Activation.update({ id }, { products: activation.products });
      }
      await Activation.update({ id }, { status: "approved" });

      const user = await User.findOne({ id: activation.userId });

      const points_total = user.points + activation.points;
      console.log({ points_total });

      // Solo activación full (>=100 puntos)
      const activated = user.activated ? true : points_total >= 100;
      const _activated = activated; // Sincronizar ambos campos
      console.log({ activated });

      await User.update(
        { id: user.id },
        {
          activated,
          _activated,
          points: points_total,
        }
      );
      // Actualizar total_points en el árbol
      await updateTotalPointsCascade(User, Tree, user.id);

      if (activated) {
        const transactions = await Transaction.find({
          user_id: user.id,
          virtual: true,
        });

        for (let transaction of transactions) {
          console.log({ transaction });
          await Transaction.update({ id: transaction.id }, { virtual: false });
        }
      }

      console.log("UPDATE STOCK ...");
      const office_id = activation.office;
      const products = activation.products;

      const office = await Office.findOne({ id: office_id });

      if (office && Array.isArray(office.products)) {
        moveStock(office.products, products, -1);

        await Office.update(
          { id: office_id },
          {
            products: office.products,
          }
        );
      }

      const upgrade_arr = user.upgrade_arr || [0, 0];
      const upgrade_pos = user.upgrade_pos || 0;

      upgrade_arr[upgrade_pos] += activation.price;

      const upgrade_total = upgrade_arr[0] + upgrade_arr[1];

      const plans = await Plan.find({});

      const j = is_upgrade(user, plans, upgrade_total);

      if (j != -1) {
        const new_plan = plans[j];

        await Affiliation.insert({
          id: rand(),
          date: new Date(),
          userId: user.id,
          products: [],
          price: new_plan.amount,
          plan: new_plan,
          voucher: null,
          office: null,
          status: "approved",
          delivered: null,

          transactions: [],
          amounts: [],
        });

        await User.update(
          { id: user.id },
          {
            plan: new_plan.id,
            n: new_plan.n,

            upgrade_arr: [0, 0],
            upgrade_pos: 0,
          }
        );
      } else {
        await User.update(
          { id: user.id },
          {
            upgrade_arr,
            upgrade_pos,
          }
        );
      }

      return res.json(success());
    }

    if (action == "reject") {
      await Activation.update({ id }, { status: "rejected" });

      if (activation.transactions) {
        for (let transactionId of activation.transactions) {
          await Transaction.delete({ id: transactionId });
        }
      }

      return res.json(success());
    }

    if (action == "check") {
      console.log("check");
      await Activation.update({ id }, { delivered: true });
    }

    if (action == "uncheck") {
      console.log("uncheck");
      await Activation.update({ id }, { delivered: false });
    }

    if (action == "revert") {
      console.log("revert");

      const user = await User.findOne({ id: activation.userId });

      await Activation.delete({ id });

      user.points = user.points - activation.points;

      await User.update({ id: user.id }, { points: user.points });

      // Solo activación full (>=100 puntos)
      const activated = user.activated ? true : user.points >= 100;
      const _activated = activated; // Sincronizar ambos campos

      await User.update(
        { id: user.id },
        {
          activated,
          _activated,
        }
      );

      const transactions = activation.transactions;
      console.log(transactions);

      for (let id of transactions) {
        await Transaction.delete({ id });
      }

      console.log("UPDATE STOCK ...");
      const office_id = activation.office;
      const products = activation.products;

      const office = await Office.findOne({ id: office_id });

      if (office && Array.isArray(office.products)) {
        moveStock(office.products, products, 1);

        await Office.update(
          { id: office_id },
          {
            products: office.products,
          }
        );
      }
    }

    if (action == "change") {
      console.log("change");

      const { points } = req.body;
      console.log({ points });

      await Activation.update({ id }, { points });
    }

    return res.json(success());
  } else {
    return res.status(405).json(lib.error("Method not allowed")); // Manejo de métodos no permitidos
  }
};
