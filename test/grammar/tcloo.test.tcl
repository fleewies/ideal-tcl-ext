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

