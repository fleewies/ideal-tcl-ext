# SYNTAX TEST "source.tcl" "Tcl core syntax"

# a full-line comment
# <- comment.line.number-sign.tcl punctuation.definition.comment.tcl
#  ^^^^^^^^^^^^^^^^^^^^ comment.line.number-sign.tcl

set x 10 ;# trailing comment
# <--- keyword.control.builtin.tcl
#     ^^ - constant.numeric
#        ^ punctuation.terminator.tcl
#         ^ comment.line.number-sign.tcl punctuation.definition.comment.tcl

puts "not # a comment"
#     ^^^^^^^^^^^^^^^ string.quoted.double.tcl
#     ^^^^^^^^^^^^^^^ - comment

proc greet {name {greeting Hello}} {
# <---- storage.type.function.tcl
#    ^^^^^ entity.name.function.tcl
    puts "$greeting, $name! [clock format [clock seconds]]"
#   ^^^^ keyword.control.builtin.tcl
#         ^ punctuation.definition.variable.tcl
#          ^^^^^^^^ variable.tcl
#                           ^ meta.command-substitution.tcl punctuation.section.substitution.begin.tcl
#                            ^^^^^ keyword.control.builtin.tcl
    return [expr {$a(idx) + ${weird name} + 0x1F}]
#   ^^^^^^ keyword.control.tcl
#                 ^^^^^^^ meta.variable.array.tcl
#                  ^ variable.tcl
#                           ^^ punctuation.definition.variable.begin.tcl
#                             ^^^^^^^^^^ variable.tcl
#                                           ^^^^ - constant.numeric
}

proc ::app::util::load {} {}
#    ^^^^^^^^^^^^^^^^^ entity.name.function.tcl

if {$x > 1} { incr x } elseif {$x == 0} { break } else { continue }
# <-- keyword.control.tcl
#                      ^^^^^^ keyword.control.tcl
#                                         ^^^^^ keyword.control.tcl
#                                                 ^^^^ keyword.control.tcl

foreach item $items { lappend out "\t$item\n" }
# <------- keyword.control.tcl
#                                  ^^ constant.character.escape.tcl
#                                         ^^ constant.character.escape.tcl

namespace eval ::app {
# <--------- keyword.other.namespace.tcl
#              ^^^^^ entity.name.namespace.tcl
    variable counter 0
#   ^^^^^^^^ keyword.other.tcl
}

oo::class create Counter {
# <--------- storage.type.class.tcl
#                ^^^^^^^ entity.name.type.class.tcl
    method incr {} { my variable n; incr n }
#   ^^^^^^ storage.type.function.method.tcl
#          ^^^^ entity.name.function.method.tcl
#                    ^^ keyword.other.oo.tcl
}

set my-var notakeyword
#   ^^^^^^ - keyword
set result $::ns::value
#           ^^^^^^^^^^^ variable.tcl

set long "line one \
#                  ^ constant.character.escape.line-continuation.tcl
    line two"
#           ^ string.quoted.double.tcl punctuation.definition.string.end.tcl

# Double-quoted strings: text gets string color, variables and commands keep their own color
set msg "hello world"
#        ^^^^^^^^^^^ string.quoted.double.tcl
#        ^^^^^^^^^^^ - variable.tcl
set greet "toto ${tutu}"
#          ^^^^ string.quoted.double.tcl
#               ^^ - string.quoted.double.tcl
#                ^^^^ variable.tcl
set cmd "result: [expr {1+1}]"
#        ^^^^^^^^ string.quoted.double.tcl
#                 ^ - string.quoted.double.tcl

# Parameters of procs
proc hello {name {greeting Hello} {tag "a b"} args} {
#           ^^^^ variable.parameter.tcl
#                 ^^^^^^^^ variable.parameter.tcl
#                          ^^^^^ - variable.parameter.tcl
#                                  ^^^ variable.parameter.tcl
#                                      ^^^^^ string.quoted.double.tcl
#                                             ^^^^ variable.parameter.tcl
    puts $name
#   ^^^^ keyword.control.builtin.tcl
}
proc all args { puts $args }
#        ^^^^ variable.parameter.tcl
#               ^^^^ keyword.control.builtin.tcl
proc multi {
    first
#   ^^^^^ variable.parameter.tcl
    {second 2}
#    ^^^^^^ variable.parameter.tcl
} { set list {first second} }
#   ^^^ keyword.control.builtin.tcl
#             ^^^^^ - variable.parameter.tcl
