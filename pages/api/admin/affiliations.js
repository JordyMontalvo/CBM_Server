import db from "../../../components/db";
import lib from "../../../components/lib";
import { connectToDatabase } from '../../../lib/mongodb';
import { updateTotalPointsCascade } from '../../../components/lib'
import { moveStock } from "../../../lib/officeStock"
import { dateRangeQuery } from "../../../lib/dateRange";

const URL = process.env.DB_URL;
const name = process.env.DB_NAME;

const { Affiliation, User, Tree, Token, Transaction, Office } = db;
const { error, success, midd, ids, parent_ids, map, model, rand } = lib;

// valid filters
const q = { all: {}, pending: { status: 'pending'} }

const A = [
  "id",
  "date",
  "plan",
  "voucher",
  "status",
  "office",
  "delivered",
  "remaining",
  "pay_method",
  "bank",
  "voucher_date",
  "voucher_number",
  "amounts",
  "price",
  "products",
];
const U = ["name", "lastName", "dni", "phone"];

let users = null;
let tree = null;

const pay = {
  "pre-basic": [],
  basic: [0.1],
  standard: [0.2, 0.02, 0.02],
  business: [0.3, 0.02, 0.05, 0.01],
  master: [0.4, 0.02, 0.05, 0.01, 0.005],
  gold: [0.45, 0.02, 0.05, 0.01, 0.005],
};

async function pay_bonus(id, arr, i, aff, amount, migration, plan, _id) {
  if (!id) return;
  const user = users.find((e) => e.id == id);
  const node = tree.find((e) => e.id == id);
  if (!user || !node) return;

  const virtual = user.activated ? false : true;
  const name = migration ? "migration bonus" : "affiliation bonus";

  if (user.plan != "default" && i <= user.n - 1) {
    const rates = pay[user.plan];
    const p = plan != "basic" ? (rates && rates[i]) : 0.1;

    if (p && p > 0) {
      const txId = rand();

      await Transaction.insert({
        id: txId,
        date: new Date(),
        user_id: user.id,
        type: "in",
        value: p * amount,
        name,
        affiliation_id: aff.id,
        virtual,
        _user_id: _id,
      });

      aff.transactions.push(txId);
    }
  }

  if (i == 4 || !node.parent || plan == "basic") return;

  await pay_bonus(node.parent, arr, i + 1, aff, amount, migration, plan, _id);
}

function total_pay(id, parent_id, aff) {
  const node = tree.find((e) => e.id == id);
  if (!node) return;
  let _pay = 0;
  let r = 0;

  if (node.parentId == parent_id && !node.closeds) {
    if (node.plan == "basic") _pay = 50;
    if (node.plan == "standard") _pay = 150;
    if (node.plan == "business") _pay = 300;
    if (node.plan == "master") _pay = 500;
  }

  if (aff.plan.id == "basic") r = 0.1;
  if (aff.plan.id == "standard") r = 0.2;
  if (aff.plan.id == "business") r = 0.3;
  if (aff.plan.id == "master") r = 0.4;
  if (aff.plan.id == "gold") r = 0.45;

  _pay = _pay * r;
  aff.plan._pay += _pay;

  node.childs.forEach((_id) => {
    total_pay(_id, parent_id, aff);
  });
}

const handler = async (req, res) => {
  if (req.method == "GET") {
    const { filter, page = 1, limit = 20, search, startDate, endDate } = req.query;
    const { account } = req.query;

    if (!(filter in q)) return res.json(error("invalid filter"));

    // Crear una copia del objeto de query para no mutar el original
    let qq = { ...q[filter] };
    if (account && account !== "admin") {
      qq.office = account;
    }

    try {
      
      const { db, client } = await connectToDatabase();
      const dbClient = client.db(name);

      const pageNum = parseInt(page, 10);
      const limitNum = parseInt(limit, 10);
      const skip = (pageNum - 1) * limitNum;
      
      // Límite de seguridad para skip
      const MAX_SKIP = 1000000;
      if (skip > MAX_SKIP) {
        
        return res.json(error("Página demasiado alta. Use la búsqueda para encontrar resultados específicos."));
      }

      // Construir query de búsqueda optimizada
      let affiliationsQuery = { ...qq };
      
      // Añadir filtro de fechas si se proporcionan
      const dateFilter = dateRangeQuery(startDate, endDate);
      if (dateFilter) affiliationsQuery.date = dateFilter;
      
      if (search) {
        const searchLower = search.toLowerCase().trim();
        const searchTerms = searchLower.split(/\s+/); // Dividir por espacios
        
        // Construir query de búsqueda para nombre completo
        let userMatchQuery = {};
        if (searchTerms.length > 1) {
          // Búsqueda por nombre completo
          const firstTerm = searchTerms[0];
          const secondTerm = searchTerms.slice(1).join(' '); // Unir el resto como apellido
          const fullSearch = searchLower;
          
          userMatchQuery = {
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
              // También buscar el término completo en nombre o apellido
              { name: { $regex: fullSearch, $options: "i" } },
              { lastName: { $regex: fullSearch, $options: "i" } },
              // Búsquedas individuales por otros campos
              { dni: { $regex: fullSearch, $options: "i" } },
              { phone: { $regex: fullSearch, $options: "i" } },
            ]
          };
        } else {
          // Búsqueda simple (un solo término)
          userMatchQuery = {
            $or: [
              { name: { $regex: searchLower, $options: "i" } },
              { lastName: { $regex: searchLower, $options: "i" } },
              { dni: { $regex: searchLower, $options: "i" } },
              { phone: { $regex: searchLower, $options: "i" } },
            ]
          };
        }
        
        // Usar agregación para búsqueda eficiente
        const pipeline = [
          { $match: affiliationsQuery }, // Aplicar filtros de fecha PRIMERO
          {
            $lookup: {
              from: "users",
              localField: "userId",
              foreignField: "id",
              as: "user",
              pipeline: [
                {
                  $match: userMatchQuery
                },
                {
                  $project: { name: 1, lastName: 1, dni: 1, phone: 1 }
                }
              ]
            }
          },
          { $match: { user: { $ne: [] } } },
          { $sort: { date: -1 } },
          { $skip: skip },
          { $limit: limitNum },
          {
            $addFields: {
              name: { $arrayElemAt: ["$user.name", 0] },
              lastName: { $arrayElemAt: ["$user.lastName", 0] },
              dni: { $arrayElemAt: ["$user.dni", 0] },
              phone: { $arrayElemAt: ["$user.phone", 0] }
            }
          },
          {
            $project: { user: 0 }
          }
        ];

        const countPipeline = [
          { $match: affiliationsQuery }, // Aplicar filtros de fecha PRIMERO
          {
            $lookup: {
              from: "users",
              localField: "userId",
              foreignField: "id",
              as: "user",
              pipeline: [
                {
                  $match: {
                    $or: [
                      { name: { $regex: searchLower, $options: "i" } },
                      { lastName: { $regex: searchLower, $options: "i" } },
                      { dni: { $regex: searchLower, $options: "i" } },
                      { phone: { $regex: searchLower, $options: "i" } },
                    ]
                  }
                }
              ]
            }
          },
          { $match: { user: { $ne: [] } } },
          { $count: "total" }
        ];

        const [affiliations, countResult] = await Promise.all([
          dbClient.collection("affiliations").aggregate(pipeline).toArray(),
          dbClient.collection("affiliations").aggregate(countPipeline).toArray()
        ]);

        const totalAffiliations = countResult[0]?.total || 0;

        

        const result = affiliations.map((a) => model(a, A));

        return res.json(success({
          affiliations: result,
          total: totalAffiliations,
          totalPages: Math.ceil(totalAffiliations / limitNum),
          currentPage: pageNum,
        }));
      } else {
        // Sin búsqueda - consulta simple optimizada
        const [affiliations, totalAffiliations] = await Promise.all([
          dbClient
            .collection("affiliations")
            .find(affiliationsQuery)
            .sort({ date: -1 })
            .skip(skip)
            .limit(limitNum)
            .toArray(),
          dbClient
            .collection("affiliations")
            .countDocuments(affiliationsQuery)
        ]);

        // Obtener solo los usuarios necesarios
        const userIds = [...new Set(affiliations.map(a => a.userId))];
        const users = await dbClient
          .collection("users")
          .find({ id: { $in: userIds } })
          .project({ id: 1, name: 1, lastName: 1, dni: 1, phone: 1 })
          .toArray();

        const userMap = new Map(users.map(u => [u.id, u]));

        const result = affiliations.map((a) => {
          const user = userMap.get(a.userId);
          return {
            ...model(a, A),
            ...model(user, U)
          };
        });

        

        return res.json(success({
          affiliations: result,
          total: totalAffiliations,
          totalPages: Math.ceil(totalAffiliations / limitNum),
          currentPage: pageNum,
        }));
      }
    } catch (err) {
      console.error("Database error:", err);
      return res.status(500).json(error("Database error"));
    }
  }

  if (req.method == "POST") {
    const { id, action, voucher } = req.body;

    let affiliation = await Affiliation.findOne({ id });
    if (!affiliation) return res.json(error("affiliation not exist"));

    if (action == "updateVoucher") {
      await Affiliation.update({ id }, { voucher });
      return res.json(success());
    }

    if (action == "approve" || action == "reject") {
      if (affiliation.status == "approved")
        return res.json(error("already approved"));
      if (affiliation.status == "rejected")
        return res.json(error("already rejected"));
    }

    if (action == "approve") {
      await Affiliation.update({ id }, { status: "approved" });

      let user = await User.findOne({ id: affiliation.userId });
      const prevPlan = user.plan;
      const isGold = affiliation.plan && affiliation.plan.id === "gold";
      const isGoldUpgrade =
        isGold && (prevPlan === "master" || affiliation.plan.is_upgrade === true);
      const royaltyPoints = isGold ? (isGoldUpgrade ? 1000 : 1500) : 0;

      if (isGold) {
        const goldUpdate = {
          affiliated: true,
          activated: true,
          _activated: true,
          affiliation_date: new Date(),
          plan: "gold",
          n: affiliation.plan.n || 5,
          points: (Number(user.points) || 0) + royaltyPoints,
        };
        if (!isGoldUpgrade) {
          goldUpdate.affiliation_points = 0;
        }
        await User.update({ id: user.id }, goldUpdate);
      } else {
        await User.update(
          { id: user.id },
          {
            affiliated: true,
            activated: true,  // Activación completa automática al afiliar
            _activated: true, // Mantener sincronizado
            affiliation_date: new Date(),
            plan: affiliation.plan.id,
            n: affiliation.plan.n,
            affiliation_points: affiliation.plan.affiliation_points,
          }
        );
      }

      await updateTotalPointsCascade(User, Tree, user.id);

      // Cargar datos necesarios para pay_bonus
      tree = await Tree.find({});
      users = await User.find({});

      if (!Array.isArray(affiliation.transactions)) {
        affiliation.transactions = [];
      }

      if (isGold) {
        // Compra directa Gold ($1,500): bono fijo de US$ 225 solo al patrocinador directo (sin importar su paquete)
        if (!isGoldUpgrade) {
          const directSponsor = users.find((e) => e.id == user.parentId);
          if (directSponsor) {
            const txId = rand();
            await Transaction.insert({
              id: txId,
              date: new Date(),
              user_id: directSponsor.id,
              type: "in",
              value: 225,
              name: prevPlan === "default" ? "affiliation bonus" : "migration bonus",
              affiliation_id: affiliation.id,
              virtual: directSponsor.activated ? false : true,
              _user_id: user.id,
            });
            affiliation.transactions.push(txId);
          }
        }
        // Upgrade de Estrella a Gold ($1,000): no paga bono de afiliación a patrocinador ni niveles superiores

        if (prevPlan == "default") {
          tree.forEach((node) => {
            const _user = users.find((e) => e.id == node.id);
            if (_user) {
              node.parentId = _user.parentId;
              node.plan = _user.plan;
            }
          });

          affiliation.plan._pay = 0;
          const node = tree.find((e) => e.id == user.id);
          if (node && Array.isArray(node.childs)) {
            node.childs.forEach((_id) => {
              total_pay(_id, node.id, affiliation);
            });
          }

          if (affiliation.plan._pay) {
            let _id = rand();
            await Transaction.insert({
              id: _id,
              date: new Date(),
              user_id: user.id,
              type: "in",
              value: affiliation.plan._pay,
              name: "remaining",
              virtual: false,
            });
            affiliation.transactions.push(_id);
          }

          if (affiliation.amounts && affiliation.amounts[1]) {
            let _id = rand();
            await Transaction.insert({
              id: _id,
              date: new Date(),
              user_id: user.id,
              type: "out",
              value: affiliation.amounts[1],
              name: "remaining",
              virtual: false,
            });
            affiliation.transactions.push(_id);
          }
        }
      } else if (prevPlan == "default") {
        const plan = affiliation.plan.id;
        const amount = affiliation.plan.amount;

        if (plan != "pre-basic") {
          await pay_bonus(
            user.parentId,
            pay,
            0,
            affiliation,
            amount,
            false,
            plan,
            user.id
          );
        }

        tree.forEach((node) => {
          const _user = users.find((e) => e.id == node.id);
          if (_user) {
            node.parentId = _user.parentId;
            node.plan = _user.plan;
          }
        });

        affiliation.plan._pay = 0;
        const node = tree.find((e) => e.id == user.id);

        if (node && Array.isArray(node.childs)) {
          node.childs.forEach((_id) => {
            total_pay(_id, node.id, affiliation);
          });
        }

        if (affiliation.plan._pay) {
          let _id = rand();
          await Transaction.insert({
            id: _id,
            date: new Date(),
            user_id: user.id,
            type: "in",
            value: affiliation.plan._pay,
            name: "remaining",
            virtual: false,
          });
          affiliation.transactions.push(_id);
        }

        if (affiliation.amounts && affiliation.amounts[1]) {
          let _id = rand();
          await Transaction.insert({
            id: _id,
            date: new Date(),
            user_id: user.id,
            type: "out",
            value: affiliation.amounts[1],
            name: "remaining",
            virtual: false,
          });
          affiliation.transactions.push(_id);
        }
      } else {
        const plan = affiliation.plan.id;
        const amount = affiliation.plan.amount;

        if (plan != "pre-basic") {
          await pay_bonus(
            user.parentId,
            pay,
            0,
            affiliation,
            amount,
            true,
            plan,
            user.id
          );
        }
      }

      await Affiliation.update(
        { id },
        {
          transactions: affiliation.transactions,
          ...(royaltyPoints > 0 ? { royalty_points: royaltyPoints } : {}),
        }
      );

      // UPDATE STOCK
      const office_id = affiliation.office;
      const products = affiliation.products;
      const office = await Office.findOne({ id: office_id });

      moveStock(office.products, products, -1);

      await Office.update(
        { id: office_id },
        { products: office.products }
      );

      // migrar transacciones virtuales
      const transactions = await Transaction.find({
        user_id: user.id,
        virtual: true,
      });

      for (let transaction of transactions) {
        await Transaction.update({ id: transaction.id }, { virtual: false });
      }
    }

    if (action == "reject") {
      await Affiliation.update({ id }, { status: "rejected" });

      if (affiliation.transactions) {
        for (let transactionId of affiliation.transactions) {
          await Transaction.delete({ id: transactionId });
        }
      }
    }

    if (action == "check") {
      await Affiliation.update({ id }, { delivered: true });
    }

    if (action == "uncheck") {
      await Affiliation.update({ id }, { delivered: false });
    }

    if (action == "revert") {
      const user = await User.findOne({ id: affiliation.userId });
      const revertedRoyaltyPoints = Number(affiliation.royalty_points) || 0;
      const revertedOffice = affiliation.office;
      const revertedProducts = affiliation.products;
      const transactions = affiliation.transactions || [];

      await Affiliation.delete({ id });

      for (let txId of transactions) {
        await Transaction.delete({ id: txId });
      }

      const affiliations = await Affiliation.find({
        userId: user.id,
        status: "approved",
      });

      const pointsPatch =
        revertedRoyaltyPoints > 0
          ? { points: Math.max(0, (Number(user.points) || 0) - revertedRoyaltyPoints) }
          : {};

      if (affiliations.length) {
        affiliation = affiliations[affiliations.length - 1];
        await User.update(
          { id: user.id },
          {
            activated: false,
            _activated: false,
            plan: affiliation.plan.id,
            affiliation_date: affiliation.date,
            affiliation_points: affiliation.plan.affiliation_points,
            n: affiliation.plan.n,
            ...pointsPatch,
          }
        );
        await updateTotalPointsCascade(User, Tree, user.id);
      } else {
        await User.update(
          { id: user.id },
          {
            affiliated: false,
            activated: false,
            _activated: false,
            plan: "default",
            affiliation_date: null,
            affiliation_points: 0,
            n: 0,
            ...pointsPatch,
          }
        );
        await updateTotalPointsCascade(User, Tree, user.id);
      }

      // UPDATE STOCK
      const office = await Office.findOne({ id: revertedOffice });

      if (office && Array.isArray(office.products) && revertedProducts) {
        moveStock(office.products, revertedProducts, 1);

        await Office.update(
          { id: revertedOffice },
          { products: office.products }
        );
      }
    }

    return res.json(success());
  }
};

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
  return handler(req, res);
};
