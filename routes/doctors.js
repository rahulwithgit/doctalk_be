const express = require('express');
const { body, validationResult } = require('express-validator');
const Doctor = require('../models/Doctor');
const User = require('../models/User');
const { auth, requireRole } = require('../middleware/auth');

const router = express.Router();

// @route   GET /api/doctors
// @desc    Get all doctors with optional location and specialization filters
// @access  Public
router.get('/', async (req, res) => {
  try {
    const { 
      city, 
      state, 
      specialization, 
      latitude, 
      longitude, 
      radius = 50, // Default 50km radius
      page = 1, 
      limit = 10 
    } = req.query;

    let query = { isActive: true };

    // Location-based filtering
    if (city) {
      query['location.address.city'] = new RegExp(city, 'i');
    }
    if (state) {
      query['location.address.state'] = new RegExp(state, 'i');
    }
    if (specialization) {
      query.specialization = new RegExp(specialization, 'i');
    }

    // Geo-location filtering
    if (latitude && longitude) {
      query['location.coordinates'] = {
        $near: {
          $geometry: {
            type: 'Point',
            coordinates: [parseFloat(longitude), parseFloat(latitude)]
          },
          $maxDistance: radius * 1000 // Convert km to meters
        }
      };
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const doctors = await Doctor.find(query)
      .populate('user', 'name email phone')
      .select('-availability') // Exclude availability for list view
      .skip(skip)
      .limit(parseInt(limit))
      .sort({ 'rating.average': -1, 'rating.count': -1 });

    const total = await Doctor.countDocuments(query);

    res.json({
      doctors,
      pagination: {
        current: parseInt(page),
        pages: Math.ceil(total / parseInt(limit)),
        total
      }
    });
  } catch (error) {
    console.error('Get doctors error:', error);
    res.status(500).json({ message: 'Server error fetching doctors' });
  }
});

// @route   GET /api/doctors/:id
// @desc    Get doctor details by ID
// @access  Public
router.get('/:id', async (req, res) => {
  try {
    const doctor = await Doctor.findById(req.params.id)
      .populate('user', 'name email phone address')
      .select('-availability'); // Exclude detailed availability

    if (!doctor) {
      return res.status(404).json({ message: 'Doctor not found' });
    }

    res.json(doctor);
  } catch (error) {
    console.error('Get doctor error:', error);
    res.status(500).json({ message: 'Server error fetching doctor' });
  }
});

// @route   GET /api/doctors/:id/availability
// @desc    Get doctor availability for specific date range
// @access  Public
router.get('/:id/availability', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    
    if (!startDate || !endDate) {
      return res.status(400).json({ message: 'Start date and end date are required' });
    }

    const doctor = await Doctor.findById(req.params.id);
    if (!doctor) {
      return res.status(404).json({ message: 'Doctor not found' });
    }

    // Generate availability for the date range
    const availability = generateAvailability(doctor, new Date(startDate), new Date(endDate));

    res.json({ availability });
  } catch (error) {
    console.error('Get availability error:', error);
    res.status(500).json({ message: 'Server error fetching availability' });
  }
});

// @route   PUT /api/doctors/:id
// @desc    Update doctor profile
// @access  Private (Doctor only)
router.put('/:id', [
  auth,
  requireRole(['doctor']),
  body('specialization').optional().trim().isLength({ min: 2 }),
  body('experience').optional().isInt({ min: 0 }),
  body('consultationFee').optional().isFloat({ min: 0 }),
  body('bio').optional().trim()
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    // Check if doctor exists and belongs to the authenticated user
    const doctor = await Doctor.findOne({ 
      _id: req.params.id, 
      user: req.user._id 
    });

    if (!doctor) {
      return res.status(404).json({ message: 'Doctor profile not found' });
    }

    const updateData = req.body;
    const updatedDoctor = await Doctor.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    ).populate('user', 'name email phone');

    res.json({
      message: 'Doctor profile updated successfully',
      doctor: updatedDoctor
    });
  } catch (error) {
    console.error('Update doctor error:', error);
    res.status(500).json({ message: 'Server error updating doctor profile' });
  }
});

// @route   PUT /api/doctors/:id/working-hours
// @desc    Update doctor working hours
// @access  Private (Doctor only)
router.put('/:id/working-hours', [
  auth,
  requireRole(['doctor']),
  body('workingHours').isArray().withMessage('Working hours must be an array')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const doctor = await Doctor.findOne({ 
      _id: req.params.id, 
      user: req.user._id 
    });

    if (!doctor) {
      return res.status(404).json({ message: 'Doctor profile not found' });
    }

    doctor.workingHours = req.body.workingHours;
    await doctor.save();

    res.json({
      message: 'Working hours updated successfully',
      workingHours: doctor.workingHours
    });
  } catch (error) {
    console.error('Update working hours error:', error);
    res.status(500).json({ message: 'Server error updating working hours' });
  }
});

// Helper function to generate availability
function generateAvailability(doctor, startDate, endDate) {
  const availability = {};
  const currentDate = new Date(startDate);
  
  while (currentDate <= endDate) {
    const dayName = currentDate.toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase();
    const dateStr = currentDate.toISOString().split('T')[0];
    
    // Find working hours for this day
    const workingDay = doctor.workingHours.find(wh => wh.day === dayName && wh.isAvailable);
    
    if (workingDay) {
      availability[dateStr] = generateTimeSlots(workingDay.startTime, workingDay.endTime);
    }
    
    currentDate.setDate(currentDate.getDate() + 1);
  }
  
  return availability;
}

// Helper function to generate time slots
function generateTimeSlots(startTime, endTime) {
  const slots = [];
  const start = new Date(`2000-01-01T${startTime}`);
  const end = new Date(`2000-01-01T${endTime}`);
  
  while (start < end) {
    const slotStart = start.toTimeString().slice(0, 5);
    start.setMinutes(start.getMinutes() + 30); // 30-minute slots
    const slotEnd = start.toTimeString().slice(0, 5);
    
    slots.push({
      startTime: slotStart,
      endTime: slotEnd,
      isBooked: false
    });
  }
  
  return slots;
}

module.exports = router;
