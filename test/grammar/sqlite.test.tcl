# SYNTAX TEST "source.tcl" "Embedded SQLite SQL"

package require sqlite3
sqlite3 db app.db

db eval {SELECT id, name FROM users WHERE id = $id AND age > :age}
# <-- entity.name.function.sqlite-handle.tcl
#  ^^^^ support.function.sqlite.tcl
#       ^ punctuation.section.embedded.begin.tcl
#        ^^^^^^ meta.embedded.block.sql keyword.other.sql
#                                              ^ punctuation.definition.variable.tcl
#                                               ^^ variable.tcl
#                                                  ^^^ keyword.operator.wordlike.sql
#                                                            ^ punctuation.definition.variable.sql
#                                                             ^^^ variable.parameter.bind.sql
#                                                                ^ punctuation.section.embedded.end.tcl

$mDb eval {
# <- punctuation.definition.variable.tcl
#^^^ variable.sqlite-handle.tcl
#    ^^^^ support.function.sqlite.tcl
    -- a SQL comment
#   ^^^^^^^^^^^^^^^^ comment.line.double-dash.sql
    INSERT INTO t(a, b) VALUES ('it''s', @v)
#   ^^^^^^ keyword.other.sql
#                               ^^^^^^^ string.quoted.single.sql
#                                  ^^ constant.character.escape.sql
#                                        ^ punctuation.definition.variable.sql
#                                         ^ variable.parameter.bind.sql
}
# <- punctuation.section.embedded.end.tcl

puts "after the query"
# <---- keyword.control.builtin.tcl

$mDb onecolumn "SELECT count(*) FROM t WHERE name = '$name' AND id=[getId]"
#    ^^^^^^^^^ support.function.sqlite.tcl
#               ^^^^^^ keyword.other.sql
#                      ^^^^^ support.function.sql
#                                                     ^^^^ variable.tcl
#                                                                  ^ meta.command-substitution.tcl

set n [$::app::db exists {SELECT 1 FROM t WHERE x IS NULL}]
#       ^^^^^^^^^ variable.sqlite-handle.tcl
#                 ^^^^^^ support.function.sqlite.tcl
#                                                 ^^ keyword.operator.wordlike.sql
#                                                    ^^^^ constant.language.sql

db eval {SELECT * FROM t WHERE x ISNULL AND y NOTNULL}
#                                ^^^^^^ keyword.operator.wordlike.sql
#                                             ^^^^^^^ keyword.operator.wordlike.sql

db eval -withoutnulls {SELECT * FROM t} row { puts $row(*) }
#       ^^^^^^^^^^^^^ variable.parameter.option.tcl
#                      ^^^^^^ keyword.other.sql
#                                             ^^^^ keyword.control.builtin.tcl
#                                             ^^^^ - meta.embedded

db eval {
  CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY, msg TEXT)
# ^^^^^^ keyword.other.sql
#                                    ^^^^^^^ storage.type.sql
}

set sql {SELECT * FROM log ORDER BY id DESC LIMIT 10}
#        ^^^^^^ meta.embedded.block.sql keyword.other.sql

db transaction {
    db eval {DELETE FROM log}
#            ^^^^^^ keyword.other.sql
    puts done
#   ^^^^ keyword.control.builtin.tcl
}

$interp eval {puts hello}
#             ^^^^ keyword.control.builtin.tcl
#             ^^^^ - meta.embedded

namespace eval ::app {set x 1}
#                     ^^^ keyword.control.builtin.tcl
