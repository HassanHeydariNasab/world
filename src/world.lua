#!lua
-- shortcut: dynamic ground keys require a standalone authority; redesign before Cluster sharding.
local input = cjson.decode(ARGV[1])
local cache = {}
local MAX = 9007199254740991
local function fail(code) error({ code = code }, 0) end
local function int(v, lo, hi)
    local n = tonumber(v)
    if not n or n ~= math.floor(n) or n < (lo or -MAX) or n > (hi or MAX) then fail('invalid_state') end
    return n
end
local function str(v)
    if type(v) == 'number' then return string.format('%.0f', int(v)) end
    return v
end
local function load(key, kind)
    if cache[key] then
        if cache[key].kind ~= kind then fail('invalid_state') end
        return cache[key].value
    end
    local t = redis.call('TYPE', key).ok
    if t ~= 'none' and t ~= kind then fail('invalid_state') end
    local value, old, loaded = {}, {}, {}
    if key == 'docrefs' or kind == 'set' then
        setmetatable(value, {
            __index = function(tbl, field)
                if loaded[field] then return nil end
                local v
                if kind == 'hash' then
                    v = redis.call('HGET', key, field) or nil
                else
                    v = redis.call('SISMEMBER', key, field) == 1 and true or nil
                end
                loaded[field] = true; old[field] = v; rawset(tbl, field, v)
                return v
            end,
            __newindex = function(tbl, field, v)
                if not loaded[field] then local unused = tbl[field] end
                rawset(tbl, field, v)
            end
        })
        cache[key] = { kind = kind, value = value, old = old, loaded = loaded }
        return value
    end
    local rows = redis.call('HGETALL', key)
    if kind == 'hash' then
        for i = 1, #rows, 2 do value[rows[i]] = rows[i + 1] end
    else
        for _, v in ipairs(rows) do value[v] = true end
    end
    for k, v in pairs(value) do old[k] = v end
    cache[key] = { kind = kind, value = value, old = old }
    return value
end
local function h(key) return load(key, 'hash') end
local function members(key) return load(key, 'set') end
local function allMembers(key)
    local value = members(key)
    local entry = cache[key]
    for _, member in ipairs(redis.call('SMEMBERS', key)) do
        if not entry.loaded[member] then
            entry.loaded[member] = true; entry.old[member] = true; rawset(value, member, true)
        end
    end
    return value
end
local function put(key, field, value) h(key)[field] = str(value) end
local function remove(key, field) h(key)[field] = nil end
local function coord(x, y) return str(x) .. ',' .. str(y) end
local meta, cap, groundCap, rng
local function ground(x, y)
    local value = h('g:' .. coord(x, y))
    for k in pairs(value) do if k ~= 'playerId' and k ~= 'food' and k ~= 'contentId' then fail('invalid_state') end end
    if value.food then int(value.food, 1, groundCap) end
    if value.food and value.contentId then fail('invalid_state') end
    return value
end
local function readPlayer(id)
    local p = h('p:' .. id)
    if not p.health then fail('not_found') end
    int(p.x); int(p.y); int(p.health, 0, 100); int(p.food, 0, cap)
    if not p.name or not p.token then fail('invalid_state') end
    if ground(int(p.x), int(p.y)).playerId ~= id then fail('invalid_state') end
    return p
end
local function publicPlayer(id)
    local p = readPlayer(id)
    return {
        id = id,
        name = p.name,
        position = { x = int(p.x), y = int(p.y) },
        health = int(p.health),
        food = int(p
            .food)
    }
end
local function papers(id)
    local result = {}
    for paper in pairs(allMembers('pd:' .. id)) do
        if not h('docrefs')[paper] then fail('invalid_state') end
        result[#result + 1] = paper
    end
    table.sort(result)
    return result
end
local function mine(id, paper)
    if not members('pd:' .. id)[paper] then fail('not_carried') end
    local ref = h('docrefs')[paper]
    if not ref then fail('invalid_state') end
    return ref
end
local function rand(lo, hi)
    rng = (rng * 48271) % 2147483647
    return lo + math.floor((rng - 1) / 2147483646 * (hi - lo + 1))
end
local function expand(x, y)
    int(x); int(y)
    meta.minX = str(math.min(int(meta.minX), x)); meta.maxX = str(math.max(int(meta.maxX), x))
    meta.minY = str(math.min(int(meta.minY), y)); meta.maxY = str(math.max(int(meta.maxY), y))
end
local function sizeForPlayers()
    local area = 400 * math.max(1, int(meta.players, 0))
    local side = math.max(64, math.floor(math.sqrt(area)))
    while side * side < area do side = side + 1 end
    local lo = -math.floor(side / 2)
    expand(lo, lo); expand(lo + side - 1, lo + side - 1)
end
local function empty(x, y) return next(ground(x, y)) == nil end
local function separated(x, y)
    for dx = -9, 9 do
        for dy = -(9 - math.abs(dx)), 9 - math.abs(dx) do
            if ground(x + dx, y + dy).playerId then return false end
        end
    end
    return true
end
local function remote(x, y)
    local radius, tries = 40, 0
    while true do
        local dx, dy = rand(-radius, radius), rand(-radius, radius)
        local distance = math.abs(dx) + math.abs(dy)
        if distance >= 20 and distance <= radius and empty(x + dx, y + dy) and separated(x + dx, y + dy) then
            expand(x + dx, y + dy)
            return x + dx, y + dy
        end
        tries = tries + 1
        if tries % 64 == 0 then radius = radius + 20 end
    end
end
local directions = { { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 } }
local function spawnFood(x, y)
    local queue, visited, firstEmpty = { { x, y, 0 } }, { [coord(x, y)] = true }, nil
    local i = 1
    while i <= #queue do
        local node = queue[i]; i = i + 1
        if node[3] < 8 then
            for _, d in ipairs(directions) do
                local nx, ny = node[1] + d[1], node[2] + d[2]
                local k = coord(nx, ny)
                if not visited[k] then
                    visited[k] = true
                    local g = ground(nx, ny)
                    if not g.playerId then
                        if g.food then return end
                        if not g.contentId and not firstEmpty then firstEmpty = { nx, ny } end
                        queue[#queue + 1] = { nx, ny, node[3] + 1 }
                    end
                end
            end
        end
    end
    if not firstEmpty then fail('invalid_state') end
    expand(firstEmpty[1], firstEmpty[2])
    ground(firstEmpty[1], firstEmpty[2]).food = '20'
    meta.totalFood = str(int(meta.totalFood, 0) + 20)
end
local function supply(budget)
    budget = math.min(budget, math.max(0, 200 * math.max(1, int(meta.players, 0)) - int(meta.totalFood, 0)))
    local made, misses = 0, 0
    while made < budget do
        local x, y = rand(int(meta.minX), int(meta.maxX)), rand(int(meta.minY), int(meta.maxY))
        if empty(x, y) then
            local amount = math.min(rand(20, 40), budget - made, groundCap)
            ground(x, y).food = str(amount)
            made = made + amount
        else
            misses = misses + 1
            if misses % 64 == 0 then
                expand(int(meta.minX) - 20, int(meta.minY) - 20)
                expand(int(meta.maxX) + 20, int(meta.maxY) + 20)
            end
        end
    end
    meta.totalFood = str(int(meta.totalFood, 0) + made)
    return made
end
local function plantFarms()
    -- shortcut: whole-world planning blocks the primary; batch before large-world use.
    local minX, maxX, minY, maxY = int(meta.minX), int(meta.maxX), int(meta.minY), int(meta.maxY)
    local width, height = int(maxX - minX + 1, 1), int(maxY - minY + 1, 1)
    local totalTiles = int(width * height, 1)
    local target = math.ceil(totalTiles / 5)
    local foodTiles, blocked, cursor, counted = 0, 0, '0', {}
    repeat
        local page = redis.call('SCAN', cursor, 'MATCH', 'g:*', 'COUNT', 1000)
        cursor = page[1]
        for _, key in ipairs(page[2]) do
            if not counted[key] then
                counted[key] = true
                local x, y = string.match(key, '^g:(%-?%d+),(%-?%d+)$')
                x, y = int(x), int(y)
                if key ~= 'g:' .. coord(x, y) or x < minX or x > maxX or y < minY or y > maxY then fail('invalid_state') end
                local g = ground(x, y)
                if g.food then foodTiles = foodTiles + 1
                elseif g.playerId or g.contentId then blocked = blocked + 1 end
            end
        end
    until cursor == '0'
    if totalTiles - blocked < target then fail('insufficient_farm_space') end
    local farms, generated, addedTiles = {}, 0, 0
    local function plant(x1, y1, x2, y2)
        for x = x1, x2 do
            for y = y1, y2 do if not empty(x, y) then return false end end
        end
        for x = x1, x2 do
            for y = y1, y2 do
                local amount = math.min(rand(20, 40), groundCap)
                ground(x, y).food = str(amount)
                generated = generated + amount
                addedTiles = addedTiles + 1; foodTiles = foodTiles + 1
            end
        end
        farms[#farms + 1] = { minX = x1, minY = y1, maxX = x2, maxY = y2 }
        return true
    end
    local misses = 0
    while foodTiles < target and misses < 64 do
        local w, h = math.min(rand(3, 8), width), math.min(rand(3, 8), height)
        local x, y = rand(minX, maxX - w + 1), rand(minY, maxY - h + 1)
        if not plant(x, y, x + w - 1, y + h - 1) then misses = misses + 1 end
    end
    -- Narrow empty runs keep the coverage guarantee even when larger rectangles cannot fit.
    local y = minY
    while foodTiles < target and y <= maxY do
        local x = minX
        while foodTiles < target and x <= maxX do
            if empty(x, y) then
                local last = x
                while last < math.min(x + 7, maxX) and empty(last + 1, y) do last = last + 1 end
                plant(x, y, last, y)
                x = last + 1
            else x = x + 1 end
        end
        y = y + 1
    end
    if foodTiles < target then fail('insufficient_farm_space') end
    meta.totalFood = str(int(int(meta.totalFood, 0) + generated, 0))
    return { generated = generated, addedTiles = addedTiles, foodTiles = foodTiles,
        totalTiles = totalTiles, coverage = foodTiles / totalTiles, farms = farms }
end
local function spawn(id, name, token, old)
    local ox, oy
    if old then
        ox, oy = int(old.x), int(old.y)
    else
        local count = int(meta.players, 0)
        ox = count == 0 and 0 or math.floor(int(meta.sumX) / count)
        oy = count == 0 and 0 or math.floor(int(meta.sumY) / count)
    end
    local x, y = remote(ox, oy)
    if old then
        ground(ox, oy).playerId = nil
    else
        meta.players = str(int(meta.players, 0) + 1); sizeForPlayers()
    end
    meta.sumX = str(int(meta.sumX) + x - (old and ox or 0))
    meta.sumY = str(int(meta.sumY) + y - (old and oy or 0))
    local p = h('p:' .. id)
    p.name = old and old.name or name; p.token = token
    p.x = str(x); p.y = str(y); p.health = '100'; p.food = '0'
    ground(x, y).playerId = id
    spawnFood(x, y)
end

local function death(id)
    -- shortcut: releasing an unbounded inventory blocks the primary; measure/redesign before MMO-scale inventories.
    local p = readPlayer(id)
    if int(p.health) ~= 0 then return end
    local x, y = int(p.x), int(p.y)
    local food = int(p.food, 0, cap)
    if food > 0 then
        local gx, gy = remote(x, y)
        ground(gx, gy).food = str(food)
        p.food = '0'
    end
    for _, paper in ipairs(papers(id)) do
        local gx, gy = remote(x, y)
        ground(gx, gy).contentId = paper
        members('pd:' .. id)[paper] = nil
    end
    spawn(id, p.name, p.token, p)
end

local function run()
    meta = h('meta')
    if meta.halted then fail('authority_halted') end
    local a, id = input.command, input.playerId
    if meta.maintenance and a.type ~= 'me' and a.type ~= 'view' and a.type ~= 'documentRead' then fail('maintenance') end
    if a.type == 'init' then
        if not meta.version then
            meta.version = '1'; meta.capacity = str(a.capacity); meta.groundCapacity = str(a.groundCapacity)
            meta.players = '0'; meta.totalFood = '0'; meta.sumX = '0'; meta.sumY = '0'
            meta.minX = '-32'; meta.minY = '-32'; meta.maxX = '31'; meta.maxY = '31'
            meta.seed = str(a.seed); meta.rng = meta.seed
        end
    elseif not meta.version then
        fail('not_initialized')
    end
    if meta.version ~= '1' then fail('invalid_state') end
    cap, groundCap = int(meta.capacity, 1), int(meta.groundCapacity, 20)
    if groundCap < cap then fail('invalid_state') end
    rng = int(meta.rng, 1, 2147483646)
    int(meta.totalFood, 0); int(meta.players, 0); int(meta.sumX); int(meta.sumY)
    if int(meta.minX) > int(meta.maxX) or int(meta.minY) > int(meta.maxY) then fail('invalid_state') end
    if a.type == 'init' then
        if meta.authorityId and meta.authorityId ~= a.authorityId then fail('authority_mismatch') end
        if not meta.authorityId then meta.authorityId = a.authorityId end
        if cap ~= a.capacity or groundCap ~= a.groundCapacity then fail('settings_mismatch') end
        meta.lastSupply = str(a.now)
        sizeForPlayers()
        if int(meta.players) == 0 and int(meta.totalFood) == 0 then supply(200) end
        return { ready = true }
    end
    if a.type == 'supply' then
        if a.now - int(meta.lastSupply) < 60 then return { generated = 0 } end
        meta.lastSupply = str(a.now)
        return { generated = supply(20 * math.max(1, int(meta.players))) }
    end
    if a.type == 'farms' then return plantFarms() end
    if a.type == 'session' then
        local existing = h('p:' .. id)
        if not existing.health then
            spawn(id, a.name, a.token, nil)
        else
            readPlayer(id); existing.token = a.token
            death(id)
        end
        return { player = publicPlayer(id), documents = papers(id) }
    end
    local p = readPlayer(id)
    if input.token == '' or p.token ~= input.token then fail('unauthorized') end
    if a.type == 'me' then return { player = publicPlayer(id), documents = papers(id), foodCapacity = cap } end
    if a.type == 'view' then
        local tiles = {}
        for x = int(p.x) - a.radius, int(p.x) + a.radius do
            for y = int(p.y) - a.radius, int(p.y) + a.radius do
                local g = ground(x, y)
                if next(g) then
                    local tile = { position = { x = x, y = y } }
                    if g.playerId then tile.player = publicPlayer(g.playerId) end
                    if g.food then
                        tile.item = {
                            food = int(g.food),
                            content = cjson.null,
                            playerId = cjson.null,
                            position =
                                tile.position
                        }
                    end
                    if g.contentId then tile.documentId = g.contentId end
                    tiles[#tiles + 1] = tile
                end
            end
        end
        return { tiles = tiles, bounds = { minX = int(meta.minX), maxX = int(meta.maxX), minY = int(meta.minY), maxY = int(meta.maxY) } }
    end
    if a.type == 'logout' then
        p.token = ''; return { loggedOut = true }
    end
    if int(p.health) <= 0 then fail('dead') end
    local result = {}
    if a.type == 'move' then
        if math.abs(a.dx) + math.abs(a.dy) ~= 1 then fail('invalid_move') end
        local x, y = int(p.x), int(p.y)
        if a.from.x ~= x or a.from.y ~= y then fail('stale_position') end
        local nx, ny = int(x + a.dx), int(y + a.dy)
        if nx < int(meta.minX) or nx > int(meta.maxX) or ny < int(meta.minY) or ny > int(meta.maxY) then
            fail(
                'out_of_bounds')
        end
        local dest = ground(nx, ny)
        if dest.playerId then fail('occupied') end
        local collected, remainder = 0, 0
        if dest.food then
            local amount = int(dest.food, 1, groundCap)
            collected = math.min(amount, cap - int(p.food))
            remainder = amount - collected
            p.food = str(int(p.food) + collected)
            dest.food = remainder > 0 and str(remainder) or nil
        elseif dest.contentId then
            if not h('docrefs')[dest.contentId] then fail('invalid_state') end
            members('pd:' .. id)[dest.contentId] = true
            result.documentId = dest.contentId
            dest.contentId = nil
        end
        ground(x, y).playerId = nil; dest.playerId = id
        p.x = str(nx); p.y = str(ny); p.health = str(int(p.health) - 1)
        meta.sumX = str(int(meta.sumX) + a.dx); meta.sumY = str(int(meta.sumY) + a.dy)
        result.collected = collected; result.remainder = remainder
        death(id)
    elseif a.type == 'eat' then
        local amount = math.min(a.amount, int(p.food), 100 - int(p.health))
        if amount <= 0 then fail('nothing_to_eat') end
        if amount > int(meta.totalFood, 0) then fail('invalid_state') end
        p.food = str(int(p.food) - amount); p.health = str(int(p.health) + amount)
        meta.totalFood = str(int(meta.totalFood, 0) - amount); result.consumed = amount
    elseif a.type == 'dropFood' then
        local g = ground(int(p.x), int(p.y))
        if g.contentId then fail('ground_full') end
        local old = g.food and int(g.food, 1, groundCap) or 0
        local amount = math.min(a.amount, int(p.food), groundCap - old)
        if amount <= 0 then fail('ground_full') end
        g.food = str(old + amount); p.food = str(int(p.food) - amount)
        result.dropped = amount; result.carried = int(p.food); result.ground = int(g.food)
    elseif a.type == 'attack' then
        local target = readPlayer(a.targetId)
        if id == a.targetId or int(target.health) <= 0 or math.abs(int(p.x) - int(target.x)) + math.abs(int(p.y) - int(target.y)) ~= 1 then
            fail('out_of_reach')
        end
        p.health = str(int(p.health) - 1); target.health = str(int(target.health) - 1)
        death(id); death(a.targetId)
        result.target = publicPlayer(a.targetId)
    elseif a.type == 'rename' then
        p.name = a.name
    elseif a.type == 'documentCreate' or a.type == 'documentCopy' then
        if a.type == 'documentCopy' then
            if mine(id, a.id) ~= a.expectedRef then fail('stale_document') end
        end
        if h('docrefs')[a.newId] then fail('already_exists') end
        h('docrefs')[a.newId] = a.newRef
        members('pd:' .. id)[a.newId] = true
        result.id = a.newId; result.contentRef = a.newRef
    elseif a.type == 'documentRead' or a.type == 'documentEdit' or a.type == 'documentDelete' or a.type == 'documentDrop' then
        local ref = mine(id, a.id)
        if a.expectedRef and a.expectedRef ~= ref then fail('stale_document') end
        result.id = a.id; result.contentRef = ref
        if a.type == 'documentEdit' then
            h('docrefs')[a.id] = a.newRef; result.contentRef = a.newRef
        elseif a.type == 'documentDelete' then
            members('pd:' .. id)[a.id] = nil; h('docrefs')[a.id] = nil
        elseif a.type == 'documentDrop' then
            local g = ground(int(p.x), int(p.y))
            if g.food or g.contentId then fail('ground_full') end
            g.contentId = a.id; members('pd:' .. id)[a.id] = nil
        end
    else
        fail('invalid_command')
    end
    result.player = publicPlayer(id)
    return result
end

-- Plan everything before writing. Expected rejections never change stored state.
local ok, result = pcall(run)
if not ok then
    return cjson.encode({ error = type(result) == 'table' and result.code or 'invalid_state' })
end
if rng and meta and meta.rng ~= str(rng) then meta.rng = str(rng) end
local commands, snapshots, written = {}, {}, {}
for key, entry in pairs(cache) do
    local changes = {}
    for field, value in pairs(entry.value) do
        if entry.old[field] ~= value then
            if entry.kind == 'hash' then
                changes[#changes + 1] = field; changes[#changes + 1] = value
            else
                commands[#commands + 1] = { 'SADD', key, field }
            end
        end
    end
    if #changes > 0 then
        -- Hashes here have at most a handful of fields, except docrefs; chunk large edits.
        for i = 1, #changes, 64 do
            local cmd = { 'HSET', key }
            for j = i, math.min(i + 63, #changes) do cmd[#cmd + 1] = changes[j] end
            commands[#commands + 1] = cmd
        end
    end
    for field in pairs(entry.old) do
        if entry.value[field] == nil then
            commands[#commands + 1] = { entry.kind == 'hash' and 'HDEL' or 'SREM', key,
                field }
        end
    end
end
local encoded = cjson.encode(result)
for _, cmd in ipairs(commands) do
    local key = cmd[2]
    snapshots[key] = snapshots[key] or {}
    local fields = snapshots[key]
    if cmd[1] == 'HSET' then
        for i = 3, #cmd, 2 do fields[cmd[i]] = cache[key].old[cmd[i]] or false end
    else
        fields[cmd[3]] = cache[key].old[cmd[3]] or false
    end
end
for index, cmd in ipairs(commands) do
    local reply
    if input.failAfter and index > input.failAfter then
        reply = { err = 'injected failure' }
    else
        reply = redis.pcall(unpack(cmd))
    end
    if type(reply) == 'table' and reply.err then
        local restored = true
        for key, fields in pairs(written) do
            for field in pairs(fields) do
                local old = snapshots[key][field]
                local undo
                if cache[key].kind == 'hash' then
                    undo = old and redis.pcall('HSET', key, field, old) or redis.pcall('HDEL', key, field)
                else
                    undo = redis.pcall(old and 'SADD' or 'SREM', key, field)
                end
                if type(undo) == 'table' and undo.err then restored = false end
            end
        end
        if not restored then redis.pcall('HSET', 'meta', 'halted', '1') end
        return cjson.encode({ error = restored and 'store_failure' or 'authority_halted', uncertain = not restored })
    end
    written[cmd[2]] = written[cmd[2]] or {}
    if cmd[1] == 'HSET' then
        for i = 3, #cmd, 2 do written[cmd[2]][cmd[i]] = true end
    else
        written[cmd[2]][cmd[3]] = true
    end
end
return encoded
