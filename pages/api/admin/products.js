import db from "../../../components/db"
import lib from "../../../components/lib"
import cache from "../../../components/cache"

const { Product } = db
const { midd, success, error, rand } = lib

// Imagen del producto: URL http(s) (subida a Bunny o enlace pegado).
// undefined = no tocar; '' = quitar; otro valor inválido = error.
function parseImg(value) {
  if (value === undefined || value === null) return { skip: true }
  const img = String(value).trim()
  if (img === '') return { remove: true }
  if (!/^https?:\/\/\S+$/i.test(img) || img.length > 1000) return { invalid: true }
  return { img }
}


// Campos opcionales del producto. Ausente = no tocar; vacío = quitar.
const NUMBER_FIELDS = {
  public_price: { label: 'El precio público', max: Infinity },
  desc_percent: { label: 'El porcentaje de descuento', max: 100 },
}

function parseExtras(data) {
  const set = {}
  const unset = {}

  for (const [field, { label, max }] of Object.entries(NUMBER_FIELDS)) {
    const value = data[field]
    if (value === undefined) continue
    if (value === null || value === '') { unset[field] = ''; continue }
    const number = Number(value)
    if (!Number.isFinite(number) || number < 0 || number > max) {
      return { error: `${label} no es válido` }
    }
    set[field] = number
  }

  if (data.description !== undefined) {
    const description = String(data.description || '').trim()
    if (description.length > 500) return { error: 'La descripción admite hasta 500 caracteres' }
    if (description) set.description = description
    else unset.description = ''
  }

  return { set, unset }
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


  await midd(req, res)

  if(req.method == 'GET') {

    let products = await Product.find({})

    // response
    return res.json(success({
      products
    }))
  }

  if(req.method == 'POST') { ; console.log('POST ...')

    const { action } = req.body

    if (action == 'edit') { ; console.log('edit ...')

      const { id } = req.body
      const { _name, _type, _price, aff_price_check, desc_price_check, val_check, val_desc_check } = req.body.data

      const image = parseImg(req.body.data._img)
      if (image.invalid) return res.json(error('El enlace de la imagen no es válido'))
      const extras = parseExtras(req.body.data)
      if (extras.error) return res.json(error(extras.error))
      if (Object.keys(extras.set).length)   await Product.update({ id }, extras.set)
      if (Object.keys(extras.unset).length) await Product.un_update({ id }, extras.unset)
      if (image.img)    await Product.update({ id }, { img: image.img })
      if (image.remove) await Product.un_update({ id }, { img: '' })

      await Product.update({ id }, {
        name: _name,
        type: _type,
        price: _price,
      })

      if(aff_price_check) {
        const { _aff_price } = req.body.data

        await Product.update({ id }, {
          aff_price: _aff_price,
        })
      } else {

        await Product.un_update({ id }, {
          aff_price: '',
        })
      }

      if(desc_price_check) {
        const { _desc_price } = req.body.data

        await Product.update({ id }, {
          desc_price: _desc_price,
        })
      } else {

        await Product.un_update({ id }, {
          desc_price: '',
        })
      }

      if(val_check) {
        const { _val } = req.body.data

        await Product.update({ id }, {
          val: _val,
        })
      } else {

        await Product.un_update({ id }, {
          val: '',
        })
      }

      if(val_desc_check) {
        const { _val_desc } = req.body.data

        await Product.update({ id }, {
          val_desc: _val_desc,
        })
      } else {

        await Product.un_update({ id }, {
          val_desc: '',
        })
      }
      
      // Limpiar cachés de productos para que se reflejen los cambios en afiliaciones
      cache.clearProductCaches();
    }

    if (action == 'add') { ; console.log('add ...')

      const { name, type, price, aff_price_check, aff_price, desc_price_check, desc_price } = req.body.data

      const extras = parseExtras(req.body.data)
      if (extras.error) return res.json(error(extras.error))
      const optional = { ...extras.set, ...(desc_price_check ? { desc_price } : {}) }

      const image = parseImg(req.body.data.img)
      if (image.invalid) return res.json(error('El enlace de la imagen no es válido'))
      const img = image.img ? { img: image.img } : {}

      if(aff_price_check) {
        await Product.insert({
          id: rand(),
          name: name,
          type: type,
          price,
          aff_price,
          ...img,
          ...optional,
        })
      } else {
        await Product.insert({
          id: rand(),
          name: name,
          type: type,
          price,
          ...img,
          ...optional,
        })
      }
      
      // Limpiar cachés de productos para que se reflejen los cambios en afiliaciones
      cache.clearProductCaches();
    }
    if (action == 'delete') { ; console.log('delete ...')

      const { id } = req.body

      await Product.delete({ id })
      
      // Limpiar cachés de productos para que se reflejen los cambios en afiliaciones
      cache.clearProductCaches();
    }

    // response
    return res.json(success({}))
  }
}
