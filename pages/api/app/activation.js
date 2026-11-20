import db  from "../../../components/db"
import lib from "../../../components/lib"
import { getUserPromotionState, validateOrderPromotions } from "../../../lib/promotionsHelper"

const { User, Session, Product, Activation, Office, Transaction } = db
const { error, success, midd, map, rand, acum } = lib


export default async (req, res) => {
  if (await midd(req, res)) return;

  let { session } = req.query

  // valid session
  session = await Session.findOne({ value: session })
  if(!session) return res.json(error('invalid session'))

  // check verified
  const user = await User.findOne({ id: session.id })
  console.log(user.plan)

  // get plans
  let _products = await Product.find({})

  let i

  if(user.plan == 'pre-basic')    i = 0
  if(user.plan == 'basic')    i = 1
  if(user.plan == 'standard') i = 2
  if(user.plan == 'business') i = 3
  if(user.plan == 'master')   i = 4
  console.log({i})

  _products.forEach(p => {

    // Solo usuarios con activación full (>=100 puntos) obtienen descuentos
    if(user.activated) {

      if(p.desc_price) {
        p.price = p.desc_price[i]
      } else {
        p.price = p.price[i]
      }

      if(p.val_desc) {
        p.val = p.val_desc
      }

    } else {
      p.price = p.price[i]
    }

    if(!p.price) p.price = 0
  })

  const profit = user.profit ? user.profit : 0


  // get transactions
  const  transactions = await Transaction.find({ user_id: user.id, virtual: {$in: [null, false]} }) || []
  const _transactions = await Transaction.find({ user_id: user.id, virtual:              true    }) || []

  const  ins  = acum( transactions, {type: 'in' }, 'value')
  const  outs = acum( transactions, {type: 'out'}, 'value')
  const _ins  = acum(_transactions, {type: 'in' }, 'value')
  const _outs = acum(_transactions, {type: 'out'}, 'value')

  const  balance =  ins -  outs
  const _balance = _ins - _outs



  if(req.method == 'GET') {

    // Filtrar solo oficinas activas
    const allOffices = await Office.find({})
    const offices = allOffices.filter(office => office.active !== false)

    // Estado de promociones quincenales para la tienda
    let promoState = { promotions: [], previousEligibleAmount: 0 }
    try {
      promoState = await getUserPromotionState(user.id)
    } catch (err) {
      console.error('Error calculando cupos de promoción:', err)
    }

    // response
    return res.json(success({
      name:       user.name,
      lastName:   user.lastName,
      affiliated: user.affiliated,
      activated:  user.activated,
     _activated:  user._activated,
      plan:       user.plan,
      country:    user.country,
      photo:      user.photo,
      tree:       user.tree,
      
      products:  _products,
      points:     user.points,
      profit,
      offices,

      balance,
     _balance,

      // Promociones en tienda
      promotions: promoState.promotions || [],
      previous_eligible_amount: promoState.previousEligibleAmount || 0,
    }))
  }

  if(req.method == 'POST') {

    let { products, office, check, voucher, pay_method, bank, date, voucher_number, voucher2, voucher_number2 } = req.body

    if (!Array.isArray(products) || products.length === 0) {
      return res.json(error('Debe seleccionar al menos un producto'))
    }

    // Validar promociones, tramos quincenales y cupos en el servidor
    try {
      const validation = await validateOrderPromotions({ userId: user.id, products })
      if (!validation.valid) {
        return res.json(error(validation.msg || 'Error al validar las promociones'))
      }
      products = validation.sanitizedProducts
    } catch (err) {
      console.error('Error en validación de promociones:', err)
      return res.json(error('Error al procesar las promociones: ' + err.message))
    }

    const points = products.reduce((a, b) => a + (b.val !== undefined && b.val !== null ? Number(b.val) : Number(b.price)) * (Number(b.total) || 0), 0)
    const total  = products.reduce((a, b) => a + (Number(b.total) || 0), 0)
    let price = products.reduce((a, b) => a + (Number(b.price) || 0) * (Number(b.total) || 0), 0)

    // let __total = _total
    // if(__total % 2) {
    //   console.log('impar')
    //   __total -= 1
    // }
    // let desc = __total / 2 * 10
    // console.log({ desc })
    // price = price - desc

    let transactions = []
    let amounts

    if(check) {

      const a = _balance < price ? _balance : price
      const r = (price - _balance) > 0 ? price - _balance : 0
      const b = balance < r ? balance : r
      const c = price - a - b
      // console.log({ a, b, c })
      const id1 = rand()
      const id2 = rand()

      amounts = [a, b, c]

      if(a) {
        transactions.push(id1)

        await Transaction.insert({
          id:      id1,
          date:    new Date(),
          user_id:  user.id,
          type:   'out',
          value:   a,
          name:   'activation',
          virtual: true,
        })
      }

      if(b) {
        transactions.push(id2)

        await Transaction.insert({
          id:      id2,
          date:    new Date(),
          user_id:  user.id,
          type:   'out',
          value:   b,
          name:   'activation',
          virtual: false,
        })
      }
    }

    // save new activation
    await Activation.insert({
      id:     rand(),
      date:   new Date(),
      userId: user.id,
      products,
      price,
      points,
      total,
      // _total,
      check,
      voucher,
      transactions,
      amounts,
      office,
      status: 'pending',
      delivered: false,
      closed: false,

      pay_method,
      bank,
      voucher_date: date,
      voucher_number,
      // segundo voucher (opcional)
      voucher2: voucher2 || null,
      voucher_number2: voucher2 ? (voucher_number2 || null) : null,
    })

    // response
    return res.json(success())
  }
}
