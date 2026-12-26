# Coverage fixture: reports whether the agent records lines.
puts "on=$::tcldbg::covOn trace=[llength [trace info execution ::source]]"
puts "hits=[array size ::tcldbg::covHit]"
set x 1
puts "hits=[array size ::tcldbg::covHit]"
