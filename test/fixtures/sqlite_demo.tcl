# Smoke test for the SQLite Tcl interface (also a highlighting showcase).
package require sqlite3

sqlite3 db :memory:
set mDb db

db eval {
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER)
}
foreach {name age} {alice 31 bob 27} {
    db eval {INSERT INTO users (name, age) VALUES ($name, :age)}
}
set n [$mDb onecolumn {SELECT count(*) FROM users WHERE age > 18}]
set who [$mDb eval "SELECT name FROM users WHERE age = '27'"]
puts "users=$n who=$who"
db close
