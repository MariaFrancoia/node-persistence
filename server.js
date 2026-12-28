import 'dotenv/config'
import express from 'express'
import { access, readdir, stat, mkdir, rename } from 'fs/promises'
import path from 'path'
import multer from 'multer'
import { watch } from 'fs'

const HD_ROOT = process.env.HD_ROOT
const PORT = Number(process.env.PORT) || 3333
const ROOT = path.resolve(HD_ROOT)
const LARAVEL_URL = process.env.LARAVEL_URL

const TEMP = path.join(ROOT, '.tmp')

const LIXEIRA = path.join(ROOT, '.lixeira')

const PROTEGIDAS = ['contratospainel', 'organizer', '.lixeira', '.tmp']

const upload = multer({
  dest: TEMP,
  limits: {
    fileSize: 100 * 1024 * 1024,
  },
})

const API_TOKEN = process.env.API_TOKEN

// arquivos lixo
const IGNORAR = ['Thumbs.db', 'desktop.ini', '.tmp', '.lixeira']

const app = express()
app.use(express.json())

// FUNÇÕES
// ? função que pega o caminho seguro impedindo o acesso a outros caminhos ou pastas
function caminhoSeguro(relativo) {
  if (!relativo) throw new Error('Caminho vazio')
  const completo = path.resolve(ROOT, relativo)
  const rel = path.relative(ROOT, completo)

  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Caminho fora do HD')
  }
  return completo
}

// ? função middleware para segurança
function exigirToken(req, res, next) {
  const enviado = req.headers['x-api-token']
  if (!API_TOKEN || enviado !== API_TOKEN) {
    return res.status(401).json({ erro: 'Não autorizado' })
  }
  next()
}

// ? função que renomeia repetidas
async function nomeLivre(pasta, nome) {
  const ext = path.extname(nome)
  const base = path.basename(nome, ext)
  let tentativa = nome
  let n = 1
  while (true) {
    try {
      await access(path.join(pasta, tentativa))

      tentativa = `${base}_${n}${ext}`

      n++
    } catch {
      return path.join(pasta, tentativa)
    }
  }
}

async function enviarMudancas() {
  const pastas = [...pendentes]
  pendentes.clear()
  console.log('mudou: ', pastas, 'horário: ', new Date().toLocaleTimeString('pt-BR'))

  try {
    // const resp =
    await fetch(LARAVEL_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-token': API_TOKEN,
      },
      body: JSON.stringify({ pastas }),
    })
    // console.log((await resp.text()).slice(0, 300))
  } catch (err) {
    console.error('Falha ao avisar o Laravel: ', err.message, err.cause)
  }
}

// ROTAS
// * middleware aqui
app.use(exigirToken)

//* testa se o hd está ligado ou não
app.get('/health', async (req, res) => {
  try {
    await access(ROOT)
    res.json({ ok: true })
  } catch (err) {
    res.status(503).json({ ok: false, erro: 'HD indisponível', messageerro: err.message })
  }
})

//* pega as pastas
app.get('/arquivos', async (req, res) => {
  let pasta

  try {
    pasta = caminhoSeguro(req.query.path)
  } catch (err) {
    return res.status(400).json({ erro: err.message })
  }

  try {
    const itens = await readdir(pasta, { withFileTypes: true })
    const lista = []

    for (const item of itens) {
      if (IGNORAR.includes(item.name)) continue
      const info = await stat(path.join(pasta, item.name))

      lista.push({
        nome: item.name,
        tipo: item.isDirectory() ? 'pasta' : 'arquivo',
        tamanho: info.size,
        modificado: info.mtime,
      })
    }

    res.json(lista)
  } catch (err) {
    if (err.code === 'ENOENT') {
      return res.status(404).json({ erro: 'Pasta não encontrada' })
    }
    res.status(500).json({ erro: 'Erro ao ler a pasta' })
  }
})

//* pega os arquivos das pastas
app.get('/arquivo', async (req, res) => {
  let arquivo

  try {
    arquivo = caminhoSeguro(req.query.path)
  } catch (err) {
    return res.status(400).json({ erro: err.message })
  }

  try {
    const info = await stat(arquivo)

    if (!info.isFile()) {
      return res.status(400).json({ erro: 'Isso é uma pasta, não um arquivo' })
    }
  } catch {
    return res.status(404).json({ erro: 'Arquivo não encontrado' })
  }

  if (req.query.baixar === '1') {
    res.download(arquivo)
  } else {
    res.sendFile(arquivo)
  }
})

// * upload dos arquivos colocando
app.post('/upload', upload.array('files'), async (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ erro: 'Nenhum arquivo enviado' })
  }

  let destino
  try {
    destino = caminhoSeguro(req.body.path)
  } catch (err) {
    return res.status(400).json({ erro: err.message })
  }

  await mkdir(destino, { recursive: true })

  const salvos = []
  for (const file of req.files) {
    const nomeOriginal = Buffer.from(file.originalname, 'latin1').toString('utf8')
    const final = await nomeLivre(destino, nomeOriginal)
    await rename(file.path, final)
    salvos.push(path.relative(ROOT, final).replaceAll('\\', '/'))
  }
  res.status(201).json({ salvos })
})

app.delete('/apagar', async (req, res) => {
  let alvo
  try {
    alvo = caminhoSeguro(req.body.path)
  } catch (err) {
    return res.status(400).json({ erro: err.message })
  }

  const rel = path.relative(ROOT, alvo)

  if (rel === '' || PROTEGIDAS.includes(rel.toLowerCase())) {
    return res.status(403).json({ erro: 'Essa pasta não pode ser apagada' })
  }
  try {
    await access(alvo)
  } catch {
    return res.status(404).json({ erro: 'Não encontrado' })
  }

  const agora = new Date().toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '-')
  const destino = path.join(LIXEIRA, agora, rel)

  await mkdir(path.dirname(destino), { recursive: true })
  await rename(alvo, destino)
  res.json({
    ok: true,
    lixeira: path.relative(ROOT, destino).replaceAll('\\', '/'),
  })
})

app.post('/mover', async (req, res) => {
  let origem, destino
  try {
    origem = caminhoSeguro(req.body.de)
    destino = caminhoSeguro(req.body.para)
  } catch (err) {
    return res.status(400).json({ erro: err.message })
  }

  const relOrigem = path.relative(ROOT, origem)

  if (relOrigem === '' || PROTEGIDAS.includes(relOrigem.toLowerCase())) {
    return res.status(403).json({ erro: 'Essa pasta não pode ser movida' })
  }

  try {
    await access(origem)
  } catch {
    return res.status(404).json({ erro: 'Origem não encontrada' })
  }

  try {
    await access(destino)
    return res.status(409).json({ erro: 'Já existe algo com esse nome no destino' })
  } catch {}

  await mkdir(path.dirname(destino), { recursive: true })

  await rename(origem, destino)

  res.json({ ok: true, para: path.relative(ROOT, destino).replaceAll('\\', '/') })
})

app.use((err, req, res, next) => {
  console.error(err)

  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ erro: 'Arquivo muito grande (máx. 100 MB)' })
  }

  res.status(500).json({ erro: 'Erro interno no servidor do HD' })
})

const pendentes = new Set()

let timer = null

watch(ROOT, { recursive: true }, (evento, nome) => {
  if (!nome) return
  if (evento !== 'rename') return

  const partes = nome.split(path.sep)

  if (partes.some((p) => IGNORAR.includes(p))) return

  const pasta = path.dirname(nome).replaceAll('\\', '/')

  pendentes.add(pasta)
  clearTimeout(timer)

  timer = setTimeout(enviarMudancas, 2000)
})

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Servidor rodando na porta ${PORT}`)
})
