package provide demo 1.2
namespace eval demo {
  namespace export add sub
  proc add {a {b 1}} {expr {$a+$b}}
  proc sub {a b} {expr {$a-$b}}
  namespace ensemble create
}
oo::class create demo::Counter {
  superclass oo::object
  constructor {start args} {set x $start}
  method inc {{by 1}} {}
  method reset {} {}
}
proc demo::helper {x args} {}
