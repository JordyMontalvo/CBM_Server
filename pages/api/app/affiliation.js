import db  from "../../../components/db"
import lib from "../../../components/lib"
import cache from "../../../components/cache"

const { User, Session, Plan, Product, Affiliation, Office, Tree, Transaction } = db
const { error, success, midd, rand, acum } = lib

// Función para obtener planes con cache
async function getPlans() {
  let plansCache = cache.getCache('plans');
  if (!plansCache) {
    plansCache = await Plan.find({});
    cache.setCache('plans', plansCache);
  }
  return plansCache;
}

// Función para obtener productos con cache
async function getProducts() {
  let productsCache = cache.getCache('products');
  if (!productsCache) {
    productsCache = await Product.find({ aff_price: {$exists: true }});
    cache.setCache('products', productsCache);
  }
  return productsCache;
}

// Función para obtener oficinas con cache (solo activas)
async function getOffices() {
  let officesCache = cache.getCache('offices');
  if (!officesCache) {
    const allOffices = await Office.find({});
    // Filtrar solo oficinas activas (active !== false significa que es true o undefined, ambos se consideran activas)
    officesCache = allOffices.filter(office => office.active !== false);
    cache.setCache('offices', officesCache);
  }
  // Siempre filtrar para asegurar que solo se devuelvan oficinas activas
  // Esto es importante por si el cache tiene datos antiguos
  return officesCache.filter(office => office.active !== false);
}

// Función optimizada para calcular pagos
function calculatePayments(user, tree) {
  let pay_basic = 0;
  let pay_standard = 0;
  let pay_business = 0;
  let pay_master = 0;
  let pay_gold = 0;

  function total_pay(id, parent_id) {
    const node = tree.find(e => e.id == id);
    if (!node) return;

    let val = 0;
    if (node.parentId == parent_id && !node.closeds) {
      if (node.plan == 'basic') val = 50;
      if (node.plan == 'standard') val = 150;
      if (node.plan == 'business') val = 300;
      if (node.plan == 'master') val = 500;
    }

    pay_basic += 0.1 * val;
    pay_standard += 0.2 * val;
    pay_business += 0.3 * val;
    pay_master += 0.4 * val;
    pay_gold += 0.45 * val;

    // Limitar recursión para evitar timeouts
    if (node.childs && node.childs.length > 0) {
      node.childs.slice(0, 10).forEach(_id => { // Limitar a 10 hijos máximo
        total_pay(_id, parent_id);
      });
    }
  }

  const userNode = tree.find(e => e.id == user.id);
  if (userNode && userNode.childs) {
    userNode.childs.slice(0, 5).forEach(_id => { // Limitar a 5 hijos máximo
      total_pay(_id, userNode.id);
    });
  }

  return { pay_basic, pay_standard, pay_business, pay_master, pay_gold };
}

export default async (req, res) => {
  // CORS MANUAL AGRESIVO
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  // Timeout de 20 segundos
  const timeout = setTimeout(() => {
    if (!res.headersSent) {
      res.status(503).json({
        success: false,
        message: 'La solicitud está tardando demasiado. Por favor, inténtalo de nuevo.',
        timeout: true
      });
    }
  }, 20000);

  try {

    // valid session
    let { session } = req.query;
    const sessionData = await Session.findOne({ value: session });
    if (!sessionData) {
      clearTimeout(timeout);
      return res.json(error('invalid session'));
    }

    // get USER
    const user = await User.findOne({ id: sessionData.id });
    if (!user) {
      clearTimeout(timeout);
      return res.json(error('user not found'));
    }

    // Consultas paralelas optimizadas
    const [plans, products, affiliation, affiliations, transactions, _transactions] = await Promise.all([
      getPlans(),
      getProducts(),
      Affiliation.findOneLast({ userId: user.id, status: { $in: ['pending', 'approved'] } }),
      Affiliation.find({ userId: user.id, status: 'approved' }),
      Transaction.find({ user_id: user.id, virtual: {$in: [null, false]} }),
      Transaction.find({ user_id: user.id, virtual: true })
    ]);

    // Procesar planes según afiliación (clonar para no mutar el caché global)
    let processedPlans = plans.map(p => ({ ...p }));
    const planIndex = {
      'pre-basic': 1,
      'basic': 2,
      'standard': 3,
      'business': 4,
      'master': 5,
      'gold': 6,
    };
    const currentPlanId =
      (affiliation && affiliation.status == 'approved' && affiliation.plan && affiliation.plan.id) ||
      (user.plan && user.plan !== 'default' ? user.plan : null);

    if (currentPlanId) {
      const removeCount = planIndex[currentPlanId] || 0;
      processedPlans = processedPlans.slice(removeCount);
    }

    // Upgrade de Estrella (master) a Gold: solo paga la diferencia de US$ 1,000 ($1,500 - $500)
    if (currentPlanId === 'master') {
      processedPlans = processedPlans.map(p =>
        p.id === 'gold'
          ? { ...p, amount: 1000, kit: 0, is_upgrade: true, from_plan: 'master', full_amount: 1500 }
          : p
      );
    }

    // Calcular balances
    const ins = acum(transactions, {type: 'in'}, 'value');
    const outs = acum(transactions, {type: 'out'}, 'value');
    const _ins = acum(_transactions, {type: 'in'}, 'value');
    const _outs = acum(_transactions, {type: 'out'}, 'value');

    const balance = ins - outs;
    const _balance = _ins - _outs;

    // Solo procesar árbol si es necesario y el usuario es default
    if (user.plan == 'default') {
      try {
        const [users, treeData] = await Promise.all([
          User.findOptimized(
            { tree: true },
            { id: 1, plan: 1, affiliation_points: 1, parentId: 1, closeds: 1, _id: 0 },
            null
          ),
          Tree.find({})
        ]);

        // Crear mapa de usuarios para acceso rápido
        const userMap = new Map(users.map(u => [u.id, u]));

        // Procesar árbol de forma optimizada
        treeData.forEach(node => {
          const userData = userMap.get(node.id);
          if (userData) {
            node.plan = userData.plan;
            node.affiliation_points = userData.affiliation_points;
            node.parentId = userData.parentId;
            node.closeds = userData.closeds ? true : false;
          }
        });

        // Calcular pagos de forma optimizada
        const payments = calculatePayments(user, treeData);

        const payByPlan = {
          'pre-basic': 0,
          basic: payments.pay_basic,
          standard: payments.pay_standard,
          business: payments.pay_business,
          master: payments.pay_master,
          gold: payments.pay_gold,
        };
        processedPlans.forEach(p => {
          if (p.id in payByPlan) p.pay = payByPlan[p.id];
        });
      } catch (treeError) {
        console.error('Error procesando árbol:', treeError);
        // Continuar sin procesar el árbol si hay error
      }
    }

    if (req.method == 'GET') {
      const offices = await getOffices();

      clearTimeout(timeout);
      return res.json(success({
        name: user.name,
        lastName: user.lastName,
        affiliated: user.affiliated,
        _activated: user._activated,
        activated: user.activated,
        plan: user.plan,
        country: user.country,
        photo: user.photo,
        tree: user.tree,
        plans: processedPlans,
        products,
        affiliation,
        affiliations,
        offices,
        balance,
        _balance,
      }));
    }

    if (req.method == 'POST') {
      let { products, price, final_plan, voucher, office, check, remaining, pay_method, bank, date, voucher_number } = req.body;

      const plan = processedPlans.find(e => e.id == final_plan);
      if (!plan) {
        clearTimeout(timeout);
        return res.json(error('Plan not found'));
      }
      if (Number(price) < Number(plan.amount)) {
        clearTimeout(timeout);
        return res.json(error(`El monto mínimo para el paquete ${plan.name} es $${plan.amount}`));
      }

      let transactions = [];
      let amounts;

      if (!check) {
        const pay = plan.pay || 0;
        const a = balance < price ? balance : price;
        const r = (price - balance) > 0 ? price - balance : 0;
        const b = pay < r ? pay : r;
        const c = price - a - b;

        amounts = [a, b, c];

        if (a > 0) {
          const id1 = rand();
          transactions.push(id1);

          await Transaction.insert({
            id: id1,
            date: new Date(),
            user_id: user.id,
            type: 'out',
            value: a,
            name: 'affiliation',
          });
        }
      }

      await Affiliation.insert({
        id: rand(),
        date: new Date(),
        userId: user.id,
        products,
        price,
        plan,
        voucher,
        office,
        status: 'pending',
        delivered: false,
        transactions,
        amounts,
        remaining,
        pay_method,
        bank,
        voucher_date: date,
        voucher_number,
      });

      clearTimeout(timeout);
      return res.json(success());
    }

  } catch (err) {
    console.error('Error en affiliation API:', err);
    clearTimeout(timeout);
    return res.status(500).json(error('Internal server error'));
  }
};