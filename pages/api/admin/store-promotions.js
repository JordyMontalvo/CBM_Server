import db from "../../../components/db"
import lib from "../../../components/lib"
import { connectToDatabase } from "../../../lib/mongodb"
import { getStorePromotionSettings } from "../../../lib/promotionsHelper"

const { StorePromotion } = db
const { midd, success, error, rand } = lib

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

  if (req.method === 'GET') {
    try {
      const [promotions, settings] = await Promise.all([
        StorePromotion.find({}),
        getStorePromotionSettings(),
      ]);
      return res.json(success({ promotions: promotions || [], settings }));
    } catch (err) {
      console.error('Error al listar promociones:', err);
      return res.json(error(err.message));
    }
  }

  if (req.method === 'POST') {
    const { action, id, data } = req.body || {};

    if (action === 'update_settings') {
      const allow = Boolean(req.body.allow_one_each_per_100);
      const { db: database } = await connectToDatabase();
      await database.collection('store_settings').updateOne(
        { id: 'store_promotions' },
        {
          $set: {
            id: 'store_promotions',
            allow_one_each_per_100: allow,
            updated_at: new Date(),
          },
        },
        { upsert: true }
      );
      return res.json(success({ settings: { allow_one_each_per_100: allow } }));
    }

    if (action === 'create') {
      const { name, img, price, val, units_per_100, active } = data || {};

      if (!name || String(name).trim() === '') {
        return res.json(error('El nombre de la promoción es obligatorio'));
      }
      if (price === undefined || price === null || isNaN(Number(price)) || Number(price) < 0) {
        return res.json(error('El precio de venta debe ser un número mayor o igual a 0'));
      }
      if (val === undefined || val === null || isNaN(Number(val)) || Number(val) < 0) {
        return res.json(error('El valor a comisionar debe ser un número mayor o igual a 0'));
      }

      const units = parseInt(units_per_100, 10);
      if (isNaN(units) || units < 1) {
        return res.json(error('El máximo de compras por socio debe ser un entero positivo (mínimo 1)'));
      }

      const promoId = rand();
      const newPromo = {
        id: promoId,
        name: String(name).trim(),
        img: img ? String(img).trim() : '',
        price: Number(price),
        val: Number(val),
        units_per_100: units,
        active: active !== false,
        created_at: new Date(),
        updated_at: new Date(),
      };

      await StorePromotion.insert(newPromo);
      return res.json(success({ promotion: newPromo }));
    }

    if (action === 'edit') {
      if (!id) return res.json(error('ID de promoción requerido'));
      const existing = await StorePromotion.findOne({ id });
      if (!existing) return res.json(error('Promoción no encontrada'));

      const { name, img, price, val, units_per_100, active } = data || {};

      const updateData = { updated_at: new Date() };

      if (name !== undefined) {
        if (!name || String(name).trim() === '') {
          return res.json(error('El nombre de la promoción no puede estar vacío'));
        }
        updateData.name = String(name).trim();
      }

      if (img !== undefined) {
        updateData.img = img ? String(img).trim() : '';
      }

      if (price !== undefined) {
        if (isNaN(Number(price)) || Number(price) < 0) {
          return res.json(error('Precio inválido'));
        }
        updateData.price = Number(price);
      }

      if (val !== undefined) {
        if (isNaN(Number(val)) || Number(val) < 0) {
          return res.json(error('Valor a comisionar inválido'));
        }
        updateData.val = Number(val);
      }

      if (units_per_100 !== undefined) {
        const units = parseInt(units_per_100, 10);
        if (isNaN(units) || units < 1) {
          return res.json(error('El máximo de compras por socio debe ser al menos 1'));
        }
        updateData.units_per_100 = units;
      }

      if (active !== undefined) {
        updateData.active = Boolean(active);
      }

      await StorePromotion.update({ id }, updateData);
      return res.json(success());
    }

    if (action === 'toggle') {
      if (!id) return res.json(error('ID de promoción requerido'));
      const existing = await StorePromotion.findOne({ id });
      if (!existing) return res.json(error('Promoción no encontrada'));

      const newActive = req.body.active !== undefined ? Boolean(req.body.active) : !existing.active;
      await StorePromotion.update({ id }, { active: newActive, updated_at: new Date() });
      return res.json(success({ active: newActive }));
    }

    if (action === 'delete') {
      if (!id) return res.json(error('ID de promoción requerido'));
      await StorePromotion.delete({ id });
      return res.json(success());
    }

    return res.json(error('Acción no reconocida'));
  }

  return res.status(405).json(error('Método no permitido'));
};

