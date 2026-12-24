# SYNTAX TEST "source.tcl" "TclOO"

oo::configurable create Point {
# <---------------- storage.type.class.tcl
    constructor {} {
        my variable x y
#          ^^^^^^^^ entity.name.function.method.tcl
#                   ^ variable.tcl
#                     ^ variable.tcl
        classvariable count
#       ^^^^^^^^^^^^^ keyword.other.oo.tcl
#                     ^^^^^ variable.tcl
        link show
#       ^^^^ keyword.other.oo.tcl
        after 100 [callback show]
#                  ^^^^^^^^ keyword.other.oo.tcl
        puts [self object]
#             ^^^^ keyword.other.oo.tcl
#                  ^^^^^^ entity.name.function.subcommand.tcl
    }
}

info object methods $p
#    ^^^^^^ entity.name.function.subcommand.tcl
#           ^^^^^^^ entity.name.function.subcommand.tcl
info class instances Point
#          ^^^^^^^^^ entity.name.function.subcommand.tcl

# Parameters of methods and constructors
oo::define Highlighter method displayTransitLetter {side node {tag ""}} {
#                      ^^^^^^ storage.type.function.method.tcl
#                             ^^^^^^^^^^^^^^^^^^^^ entity.name.function.method.tcl
#                                                   ^^^^ variable.parameter.tcl
#                                                        ^^^^ variable.parameter.tcl
#                                                              ^^^ variable.parameter.tcl
    my show $side {*}$node
#            ^^^^ variable.tcl
#                     ^^^^ variable.tcl
}
oo::define Highlighter constructor {db {size 1}} { next $db }
#                      ^^^^^^^^^^^ keyword.other.oo.tcl
#                                   ^^ variable.parameter.tcl
#                                       ^^^^ variable.parameter.tcl
#                                            ^ - variable.parameter.tcl
#                                                  ^^^^ keyword.other.oo.tcl
oo::objdefine $obj method show {a b} { puts $a }
#             ^^^^ variable.tcl
#                  ^^^^^^ storage.type.function.method.tcl
#                         ^^^^ entity.name.function.method.tcl
#                               ^ variable.parameter.tcl
oo::class create Shape {
    self method make {kind} { return [self method] }
#   ^^^^ keyword.other.oo.tcl
#        ^^^^^^ storage.type.function.method.tcl
#               ^^^^ entity.name.function.method.tcl
#                     ^^^^ variable.parameter.tcl
#                                          ^^^^^^ entity.name.function.subcommand.tcl
}
itcl::body Shape::draw {x y} { puts $x }
#                       ^ variable.parameter.tcl
#                         ^ variable.parameter.tcl
