# Fixture for the SQLite query runner tests: every query below is found by findQueries.
# db eval {SELECT 'commented out, not a query'}
package require sqlite3

sqlite3 store [lindex $argv 0]
set mDb store

proc listUsers {} {
    return [store eval {SELECT id, name FROM users ORDER BY id}]
}

proc userById {id} {
    return [store eval {SELECT name, age FROM users WHERE id = :id}]
}

proc countAdults {} {
    store onecolumn {SELECT count(*) FROM users WHERE age >= 18}
}

proc pick {cols table} {
    global mDb
    $mDb eval "SELECT [join $cols ,] FROM $table ORDER BY id"
}

set sql {SELECT name FROM users WHERE note IS NULL ORDER BY id}
set names [store eval $sql]

proc addUser {name age} {
    store eval {INSERT INTO users (name, age) VALUES (:name, @age)}
}

set exists [store exists {SELECT 1 FROM users WHERE name = $who}]

store eval {SELECT id AS uid FROM users ORDER BY id} row {
    puts $row(uid)
}
puts "sandbox eval {SELECT 'not a query'}"
store close
