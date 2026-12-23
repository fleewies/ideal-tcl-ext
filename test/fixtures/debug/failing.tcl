proc broken {} {
    error "boom"
}
puts "before"
broken
