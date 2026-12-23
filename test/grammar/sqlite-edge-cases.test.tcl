# SYNTAX TEST "source.tcl" "Embedded SQL edge cases"

sqlite3 db app.db
# <------- support.function.sqlite.tcl
#       ^^ entity.name.function.sqlite-handle.tcl
db transaction {
# <-- entity.name.function.sqlite-handle.tcl
#  ^^^^^^^^^^^ support.function.sqlite.tcl
    db eval {INSERT INTO t VALUES (1)}
#            ^^^^^^ keyword.other.sql
}
$mDb close
#    ^^^^^ support.function.sqlite.tcl
chan close $c
#    ^^^^^ - support.function.sqlite.tcl

# --- indented `set sql {SELECT` and multi-line queries in a variable
    set sql {SELECT 1}
#            ^^^^^^ meta.embedded.block.sql keyword.other.sql
set sql {
    SELECT * FROM t
#   ^^^^^^ meta.embedded.block.sql keyword.other.sql
}
# <- punctuation.section.embedded.end.tcl
set ::app::userQuery "
    DELETE FROM t WHERE id = $id"
#   ^^^^^^ meta.embedded.block.sql keyword.other.sql
#                             ^^ variable.tcl
set message {
    select this text is not SQL
#   ^^^^^^ - keyword.other.sql
}

# --- `--` comments: an escaped quote does not end a quoted body
db eval "SELECT 1 -- note \"x\""
#                 ^^^^^^^^^^^^^ comment.line.double-dash.sql
#                              ^ punctuation.definition.string.end.tcl
puts ok
# <---- keyword.control.builtin.tcl
db eval {SELECT 1 -- it's "quoted"
#                 ^^^^^^^^^^^^^^^^ comment.line.double-dash.sql
}
# <- punctuation.section.embedded.end.tcl
db eval {SELECT a FROM t WHERE b = '}'}
#                                   ^ string.quoted.single.sql
#                                     ^ punctuation.section.embedded.end.tcl

# --- only db / mDb handles carry SQL
$c eval {
    # Tcl code in a child interpreter
#   ^ comment.line.number-sign.tcl
    set x 1
#   ^^^ keyword.control.builtin.tcl
}
conn eval {SELECT 1}
#          ^^^^^^ - keyword.other.sql
$db eval {
    SELECT 1
#   ^^^^^^ meta.embedded.block.sql keyword.other.sql
}
db eval {
    update t set a = 1
#   ^^^^^^ meta.embedded.block.sql keyword.other.sql
}
$userDB query1 {SELECT 1}
#               ^^^^^^ meta.embedded.block.sql keyword.other.sql
set rows [$::app::mainDb query {
    SELECT * FROM t
#   ^^^^^^ meta.embedded.block.sql keyword.other.sql
}]

# --- `db` inside another word is not a database handle
$sandbox eval {
    set x 1
#   ^^^ keyword.control.builtin.tcl
#   ^^^ - keyword.other.sql
}
$sandbox eval {update idletasks}
#              ^^^^^^ - keyword.other.sql
$sandbox close
#        ^^^^^ - support.function.sqlite.tcl
feedback eval {SELECT 1}
#              ^^^^^^ - keyword.other.sql
$odbc eval {SELECT 1}
#           ^^^^^^ - keyword.other.sql
$dbox eval {SELECT 1}
#           ^^^^^^ - keyword.other.sql

# --- `db` as a word of the name is one
db2 eval {SELECT 1}
#         ^^^^^^ meta.embedded.block.sql keyword.other.sql
$user_db eval {SELECT 1}
#              ^^^^^^ meta.embedded.block.sql keyword.other.sql
$dbConn eval {SELECT 1}
#             ^^^^^^ meta.embedded.block.sql keyword.other.sql
$appdb eval {SELECT 1}
#            ^^^^^^ meta.embedded.block.sql keyword.other.sql
$myDB close
#     ^^^^^ support.function.sqlite.tcl
