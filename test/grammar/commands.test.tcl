# SYNTAX TEST "source.tcl" "Subcommands, dict commands, variable names and continued commands"

set d [dict create \
#      ^^^^ keyword.control.builtin.tcl
#           ^^^^^^ entity.name.function.subcommand.tcl
    list {1 2} \
#   ^^^^ - variable.key.tcl
#   ^^^^ - keyword.control
    name "carre" \
#   ^^^^ - variable.key.tcl
    $k 10]
#   ^^ variable.tcl
#      ^^ - variable.key.tcl
puts [dict get $d name size]
#          ^^^ entity.name.function.subcommand.tcl
#              ^^ variable.tcl
#                 ^^^^ - variable.key.tcl
#                      ^^^^ - variable.key.tcl
dict set d info size 12
#    ^^^ entity.name.function.subcommand.tcl
#        ^ - variable.tcl
#          ^^^^ - variable.key.tcl
#               ^^^^ - variable.key.tcl
#                    ^^ - variable.key.tcl
dict lappend d list 4
#            ^ - variable.tcl
#              ^^^^ - variable.key.tcl
string map {a b} $s
#      ^^^ entity.name.function.subcommand.tcl
namespace current
#         ^^^^^^^ entity.name.function.subcommand.tcl
set count 0
#   ^^^^^ variable.tcl
unset -nocomplain a b
#     ^^^^^^^^^^^ variable.parameter.option.tcl
#                 ^ variable.tcl
#                   ^ variable.tcl
foreach {k v} $d {}
#        ^ variable.tcl
#          ^ variable.tcl
my draw $d
# <-- keyword.other.oo.tcl
#  ^^^^ entity.name.function.method.tcl
myproc a \
    puts after
#   ^^^^ - keyword.control
#        ^^^^^ - keyword.control
proc f {} {
    # a brace in a comment line } does not close the block
#                               ^ comment.line.number-sign.tcl
#                               ^ - punctuation.section.block.end.tcl
    set x 1
#   ^^^ keyword.control.builtin.tcl
}
# <- punctuation.section.block.end.tcl
variable mNodes mEdges
#        ^^^^^^ variable.tcl
#               ^^^^^^ variable.tcl
puts $x
#    ^ support.type.variable.indicator.tcl punctuation.definition.variable.tcl
#     ^ variable.tcl
#     ^ - support.type
error "\[$args\] returned nothing"
#      ^^ meta.string.quoted.double.tcl constant.character.escape.tcl
#         ^^^^ variable.tcl
#         ^^^^ - string
#                  ^^^^^^^^^ meta.string.quoted.double.tcl
puts "${xPath}/Wert"
#       ^^^^^ variable.tcl
#       ^^^^^ - string

set gerToEng {
    Verbindung      connection
#   ^^^^^^^^^^ variable.key.tcl
#                   ^^^^^^^^^^ - variable.key.tcl
    Ende_Bestdig    end
#   ^^^^^^^^^^^^ variable.key.tcl
}
