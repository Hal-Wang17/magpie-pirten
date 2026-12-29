(() => {
  const accounts = document.getElementById("accounts")
  const columns = ["模型", "状态", "首字延迟", "输出速度", "降智率", "正常率", "样本量"]
  let rendered
  let reading = false

  function element(tag, text) {
    const node = document.createElement(tag)
    if (text !== undefined) node.textContent = text
    return node
  }

  function empty(text) {
    const note = element("p", text)
    note.className = "empty"
    return note
  }

  function accountTable(entry) {
    const section = element("section")
    const header = element("header")
    header.append(element("strong", entry.account))
    section.append(header)
    if (!entry.rows.length) {
      section.append(empty(entry.message))
      return section
    }
    header.append(element("span", entry.rows.length + " 个模型 · " + entry.source))
    const wrap = element("div")
    wrap.className = "table-wrap"
    const table = element("table")
    table.setAttribute("aria-label", entry.account + "可用模型")
    const heading = table.createTHead().insertRow()
    for (const name of columns) {
      const label = element("th", name)
      label.scope = "col"
      heading.append(label)
    }
    const body = table.createTBody()
    for (const model of entry.rows) {
      const row = body.insertRow()
      const id = element("th", model.id)
      id.scope = "row"
      const status = element("td", model.status)
      status.dataset.state = model.status
      row.append(id, status)
      for (const value of [model.first, model.speed, model.degraded, model.normal, model.samples]) {
        row.append(element("td", value))
      }
    }
    wrap.append(table)
    section.append(wrap)
    return section
  }

  function render(entries) {
    const current = entries.filter(entry => entry.expires > Date.now())
    const next = JSON.stringify(current, (key, value) => key === "expires" ? undefined : value)
    if (next === rendered) return
    const tables = current.map(accountTable)
    if (!tables.length) tables.push(empty("请在 Pirten 账号旁点击刷新，以查看可用模型。"))
    accounts.replaceChildren(...tables)
    rendered = next
  }

  function refresh() {
    if (document.hidden || reading) return
    reading = true
    const data = element("link")
    data.rel = "stylesheet"
    data.href = "readings.css?v=" + Date.now()
    data.onload = data.onerror = () => {
      try {
        const value = getComputedStyle(document.documentElement).getPropertyValue("--pirten-models")
        render(value ? JSON.parse(value) : [])
      } catch {
        render([])
      } finally {
        data.remove()
        reading = false
      }
    }
    document.head.append(data)
  }

  document.addEventListener("visibilitychange", refresh)
  refresh()
  setInterval(refresh, 5000)
})()
